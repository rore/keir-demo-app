import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backup } from 'node:sqlite';
import { createApp } from '../../src/app.mjs';
import { start } from '../../src/server.mjs';
import { legacyLinkedModule, teamBusinessModule } from '../fixtures/legacy-linked-authoring.mjs';
import { createCompiler } from '../../src/compiler.mjs';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { AuthoringError } from '../../src/authoring-provider.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { completionProofMatches } from '../../src/shared-completion-contract.mjs';
import { bundleDescriptionOptions, bundleProofMatches, CATALOG_CHECK, COMPOSED_MANIFEST, GROUPED_GUARD_LOOKUP_CHECK, PRIORITY_INEQUALITY_CHECK, AFTER_SAVE_PRIORITY_CHECK, TRIGGER_DUE_CHECK, readTaskBundle } from '../../src/shared-task-bundle.mjs';
import { openData, taskService } from '../../src/data.mjs';
import { teamProjectService } from '../../src/team-native.mjs';
import { installTeamRevision } from '../../src/team-runtime.mjs';
import { seedTaskEffectBinding } from '../fixtures/task-effect-schema.mjs';
import { admitTaskDraft, seedEarlierTeamDiscussion } from '../fixtures/task-authoring.mjs';
import { startAuthoringFixture } from '../fixtures/authoring-server.mjs';
import { jvmLotHost } from '../fixtures/jvm-lot-host.mjs';
import { createTeamCapability } from '../../src/team-capability.mjs';
import { createTaskCreateGuard } from '../../src/task-create-guard.mjs';
import { createSharedCompletion } from '../../src/shared-completion.mjs';
import { digest, json, sharedCompletionDefinition, sharedCreatedDefinition } from '../../src/extension-catalog.mjs';
import { navigate } from '../fixtures/workspace-ui.mjs';
import { handoffArgs, handoffExpected } from '../fixtures/shared-creation.mjs';
import { beforeCreateOffer, correction, guardRequest } from '../fixtures/shared-before-create.mjs';
import { authoredTaskBundle, bundleRequest, completedUpdateRequest, composedOffer, createdUpdateOffer, createdUpdateRequest, exactCreateOffer, exactCreateRequest,
  exactLookupUpdateOffer, exactLookupUpdateRequest, exactReadOffer, exactReadRequest, fieldGateRequest, linkedGateRequest,
  ownedLookupUpdateOffer, ownedLookupUpdateRequest, ownedProjectOffer, ownedProjectRequest, ownedProjectTitle, ownedUpdateTitle,
  personalCompletionScenarios, scenarioFollowUp, sourceUpdateOffer, studioOffer, studioWire, teamGateOffer } from '../fixtures/shared-task-bundle.mjs';

const occurredAt = '2026-03-07T16:00:00.417Z';
const cel = value => ({ cel: value });
const handoffRequest = team => 'After completion, create a high priority handoff in the same project with notes and two tags.'
  + (team ? ' Link it to the completed task and assign it to Leo.' : '');
const lookupRequest = 'Create a Dispatch audit unless “Dispatch  audit” is already open here.';
const lookupTitle = 'Dispatch  audit', createdTitle = 'Dispatch audit';
const restockTitle = 'Restock checklist', stockTitle = 'Count remaining stock';
const eightTagRequest = 'Create one follow-up after completion if any of eight receipt tags match.';
const teamScopeQuestion = 'Could the same gate also cover existing tasks?';
const teamInterruptedQuestion = 'Will newly added matching tasks get their own review?';
const orLookupRequest = 'On completion, create Count remaining stock if the task is high priority or Restock checklist is open here.';
const groupedLookupRequest = 'On completion, create Count remaining stock for high-priority tasks tagged stock, or if Restock checklist is open here.';
const groupedUpdateRequest = 'On completion, if the task has the intake tag or Low priority, clear its due date, set High priority and add ready.';
const positiveLookupRequest = create => create
  ? `When I complete a high-priority task, create “${stockTitle}” if “${restockTitle}” is open here.`
  : `After saving a high-priority task, add the tag “count” if “${restockTitle}” is open here.`;
const nearTitles = [createdTitle, 'A\u0000B', 'A⟦U+0000⟧B'];
const priorityRequest = 'When I complete a task tagged urgent, set its priority to high and change nothing else.';
const sourceDueInstant = '2026-03-08T10:30:09.417Z';
const sourceDueRequest = clear => `When a low-priority Return samples task is completed, ${clear ? 'clear its due date' : `set its due date to ${sourceDueInstant}`}.`;
const tagGuard = ['samples\u200B', 'samples⟦u+200b⟧'];
const tagInput = [...tagGuard, 'intake'];
const addTagRequest = `When a low-priority task tagged ${tagGuard.join(' and ')} is completed with no due date, add café.`;
const exactProjectGuard = 'Require intake notes for undated normal tasks in the first Café project only.';
const cafeNames = ['Caf\u00e9', 'Cafe\u0301'];
const afterSaveOnly = 'After saving a receipt, add a check. Leave completion alone.';
const guardAndCompletion = 'Require notes before saving and archive receipt tasks after completion. Do nothing just after saving.';
const negatedTagRequest = 'Before saving, block the task if the exact reference does not have the ready tag.';
const catalogRequest = 'Before saving, block high-priority tasks without notes or tasks tagged blocked. After completion, create a follow-up unless tagged archived.';
const catalogCorrection = 'Add notes or remove the blocked tag before saving.';
const catalogTaskTitle = 'Check the completed task';
const pairedFieldsRequest = 'Before saving, require both notes and a due date, or neither.';
const pairedFieldsCorrection = 'Add both notes and a due date, or leave both empty.';
const pausedTitle = 'Receiving paused';
const pausedCorrection = 'Use normal priority and wait until receiving reopens.';
const pausedRequest = `Before saving, deny high priority or an open task called ${pausedTitle} in this project.`;
const priorityParityRequest = 'Follow up on completed inspection tasks tagged packed when priority is not normal.';
const afterSavePriorityRequest = 'Follow up after saving an inspection task with the specified tag and priority.';
const duePresenceRequest = 'After saving a normal service task with a due date, create an undated equipment label.';
const scenarioRequest = 'After completing a shift-change task or a task with a due date, prepare the relay handover.';
const scenarioRevision = 'Keep the follow-up, but now require both the shift-change tag and a due date.';
const replacementRequest = 'Rename the linked check to describe the warehouse handover.';
const replacementSuffix = ' against the warehouse handover ledger before the final dispatch is approved and released';
const scenarioDueRevision = 'Keep everything else and make the follow-up due exactly 24 hours after completion.';
const priorityParityTitle = 'Review the packing slip';
const contextRequest = 'Check context from my exact reference.';
const hookCasesPath = (scope, hook) => scope === 'TEAM' ? `/hooks/${hook}/cases` : `/cases/${hook}`;
async function fixture({ lost = false, loseWrite = false, dueMismatch = false, intake = false, providerOff = false,
  businessOffer, db = openData(':memory:'), appFactory = createApp } = {}) {
  const team = taskService(db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
  const intakeProjects = intake ? [...cafeNames, cafeNames[0]].map((name, i) =>
    taskService(db).createProject(i < 2 ? 'maya' : 'leo', { name, mode: 'PERSONAL' }).id) : [];
  const exactReference = intake && await taskService(db).createTask('maya', { projectId: intakeProjects[1], title: 'Exact reference' },
    { operationId: randomUUID() });
  teamProjectService(db).addMember('maya', team.id, { userId: 'leo' });
  if (businessOffer) teamProjectService(db).addMember('maya', team.id, { userId: 'sam' });
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const compiler = createCompiler(), requests = [], repairs = [];
  const compiledBusinessSources = businessOffer && new Map();
  let compilations = 0, writes = 0, hold, awaiting;
  const options = { origin, staticRoot: process.env.DAYMARK_TEST_STATIC_ROOT, sharedCompletionWriteReply(receipt) {
    writes++;
    if (typeof loseWrite === 'function' ? loseWrite(receipt) : loseWrite) throw new Error('Synthetic lost native write reply');
    return receipt;
  }, compiler: {
    async compile(source, options) {
      compilations++;
      if (hold) {
        const release = hold; hold = null;
        awaiting = true;
        await release;
      }
      if (!compiledBusinessSources) return compiler.compile(source, options);
      // The history fixture reuses exact source and model pins between Send and Confirm.
      options.signal?.throwIfAborted();
      const key = JSON.stringify([options.definition.pins, source.toString('utf8')]);
      if (compiledBusinessSources.has(key)) return compiledBusinessSources.get(key);
      const result = await compiler.compile(source, options);
      if (result.artifact) compiledBusinessSources.set(key, result);
      return result;
    },
  }, authoring: {
    config: providerOff ? readAuthoringConfig({}) : { status: 'ready', provider: 'openai', model: 'fixture', reserveMicros: 10, maxMicros: 1000 },
    checkpointFault({ phase }) {
      if (phase === 'SHARED_CONFIRM' && (typeof lost === 'function' ? lost() : lost)) throw new Error('Synthetic lost response');
    },
     providerFactory: () => ({ reserveMicros: 10, maxMicros: 1000, async complete(input) {
       const usage = { inputTokens: 20, outputTokens: 4 };
       if (input.toolResult?.id === 'note-context') {
         const { result } = JSON.parse(input.toolResult.output);
         return { text: result.items?.[0]?.notesExcerpt ? 'One permitted note excerpt was read.' : 'No note excerpts were read.', usage, calls: [] };
       }
        if (input.toolResult) {
          repairs.push(JSON.parse(input.toolResult.output));
          assert.deepEqual(input.tools.map(tool => tool.name), ['offer_proposal']);
          return { text: '', usage, estimatedMicros: 2, calls: [] };
        }
        const user = JSON.parse(input.input);
       const { model, beforeCreateModel, beforeCreateProjects, createdModel, beforeCompleteModel, priorOffer, currentRule } = user.currentContext;
       const teamScope = user.hostContext.target.scope === 'TEAM';
       const projectId = beforeCreateProjects[0].id;
       requests.push(user);
         if (businessOffer) return { text: '', usage, estimatedMicros: 2,
           calls: [{ id: 'business-offer', name: 'offer_proposal', arguments: studioWire(input.tools, businessOffer(projectId, user)) }] };
       assert.equal(input.continuation, undefined);
       assert.equal(input.toolResult, undefined);
       if (teamScope) {
         assert.match(input.instructions, /turning on a rule affects only tasks people add while that revision is selected/);
         assert.match(input.instructions, /the rule it started with, or no rule if none was selected when it was added/);
         assert.match(input.instructions, /wait for agreement before offering a future-only rule/);
         if (user.currentUserMessage === teamScopeQuestion)
           return { text: '', usage, calls: [{ id: 'scope-question', name: 'ask_clarification',
             arguments: { question: 'Which tasks should this cover?' } }] };
         if (user.currentUserMessage === teamInterruptedQuestion) throw new AuthoringError('PROVIDER_REPLY_BODY_INTERRUPTED');
       }
       if (user.currentUserMessage === contextRequest)
         return { text: '', usage, calls: [{ id: 'note-context', name: 'search_tasks',
           arguments: { projectId: exactReference.projectId, query: exactReference.title, tag: '', after: '', includeNotes: 'yes' } }] };
       const edited = user.currentUserMessage === 'Use the same behavior, but title the new task Queue check.';
      const handoff = user.currentUserMessage === handoffRequest(teamScope);
      const lookup = user.currentUserMessage === lookupRequest;
      const update = user.currentUserMessage === priorityRequest;
      const clearDue = user.currentUserMessage === sourceDueRequest(true);
      const changeDue = clearDue || user.currentUserMessage === sourceDueRequest(false);
      const addTag = user.currentUserMessage === addTagRequest;
      const offer = addTag || changeDue || update || lookup || handoff || edited || user.currentUserMessage === 'Propose a follow-up.';
        const text = { text: `Reply to ${user.currentUserMessage}`, usage: { inputTokens: 20, outputTokens: 4 }, estimatedMicros: 2 };
         const ordered = Object.hasOwn(input.tools.find(item => item.name === 'offer_proposal').parameters.properties, 'orderedSequence');
         const propose = offer => ({ ...text, calls: [{ id: 'offer', name: 'offer_proposal',
           arguments: studioWire(input.tools, { ...studioOffer(offer), ...(ordered && { orderedSequence: null }) }) }] });
        const scenarioMode = new Map([[scenarioRequest, 'either'], [scenarioRevision, 'both'], [scenarioDueRevision, 'due-only']])
          .get(user.currentUserMessage);
        if (scenarioMode) {
          const { wire } = personalCompletionScenarios(model, scenarioMode);
          return { ...text, calls: [{ id: 'offer', name: 'offer_proposal', arguments: studioWire(input.tools, wire) }] };
        }
        if (user.currentUserMessage.startsWith(duePresenceRequest)) {
          const hook = 'TaskCreated', { bindings } = authoredTaskBundle(projectId, {
            TaskBeforeCreate: beforeCreateModel, TaskCreated: createdModel, TaskCompleted: model,
          });
          const mode = user.currentUserMessage.slice(duePresenceRequest.length).trim();
          const program = JSON.parse(bindings[hook]);
          program.steps[0].id = 'inspection';
          program.steps[1].let.cel = '"service" in inspection.tags && inspection.priority == "normal" && (has(inspection.dueAt) || has(inspection.dueAt))';
          program.steps[2].args = { projectId: cel('inspection.projectId'), title: { literal: 'Print equipment label' } };
          const expected = { title: 'Print equipment label', notes: '', tags: [], priority: 'normal', dueAt: null,
            linked: false, assigneeId: null, project: 'SAME_PROJECT' };
          const cases = [
            ['service', 'normal', sourceDueInstant, expected], ['service', 'normal', null, null],
            ['serviceable', 'normal', sourceDueInstant, null], ['service', 'high', sourceDueInstant, null],
          ].map(([tag, priority, sourceDueAt, expect], i) => ({ id: `due-${i}`, title: 'Inspect equipment', tags: [tag],
            occurredAt, priority, sourceDueAt, openTitles: [], expect }));
          const offer = {
            bindings: { TaskBeforeCreate: null, TaskCreated: JSON.stringify(program), TaskBeforeComplete: null, TaskCompleted: null },
            cases: { [hook]: cases },
          };
          if (mode === 'missing witness') cases.splice(1, 1);
          if (mode === 'masked arm') {
            const a = '"service" in inspection.tags', b = '"serviceable" in inspection.tags', due = 'has(inspection.dueAt)';
            program.steps[1].let.cel = `(${a} && ${due}) || ${a} || (${b} && ${due})`;
            offer.bindings[hook] = JSON.stringify(program);
            cases[1].expect = expected;
            cases[2].expect = expected;
            cases[3].tags = ['other'];
            cases.push({ ...cases[2], id: 'due-4', sourceDueAt: null, expect: null });
          }
          if (mode === 'mixed') {
            const completed = JSON.parse(bindings.TaskCompleted);
            completed.steps[1].let.cel = '"service" in source.tags && source.priority == "normal" && has(source.dueAt)';
            completed.steps[2].args = { projectId: cel('source.projectId'), title: { literal: expected.title } };
            offer.bindings.TaskCompleted = JSON.stringify(completed);
            offer.cases.TaskCompleted = structuredClone(cases);
            program.steps[1].let.cel = '"service" in inspection.tags && inspection.priority == "normal" && !has(inspection.dueAt)';
            offer.bindings[hook] = JSON.stringify(program);
            for (const row of cases) row.sourceDueAt = row.sourceDueAt === null ? sourceDueInstant : null;
          }
          return propose(composedOffer(offer, projectId));
        }
        const priorityRequestPrefix = [priorityParityRequest, afterSavePriorityRequest].find(prefix => user.currentUserMessage.startsWith(prefix));
        if (priorityRequestPrefix) {
          const mode = user.currentUserMessage.slice(priorityRequestPrefix.length).trim();
          const twoArms = mode.startsWith('arms ');
          const retainedMixed = mode.startsWith('arms retained mixed');
          const repeated = mode.startsWith('arms repeated ') || retainedMixed;
          const packed = ['arms explicit', 'arms mixed', 'arms no packed high', 'arms no loose high',
            'arms repeated explicit', 'arms repeated explicit complete'].includes(mode) || retainedMixed
            ? '(source.priority == "low" || source.priority == "high")' : 'source.priority != "normal"';
          const loose = repeated ? packed : mode === 'arms mixed' || mode === 'arms direct' ? 'source.priority != "low"'
            : mode === 'arms wrong loose' ? 'source.priority == "normal"' : '(source.priority == "normal" || source.priority == "high")';
          const comparison = {
            'negated equality': '! ("normal" == source.priority)',
            'explicit OR': '(source.priority == "low" || source.priority == "high")',
            'wrong low only': 'source.priority == "low"',
          }[mode] ?? 'source.priority != "normal"';
          const afterSave = priorityRequestPrefix === afterSavePriorityRequest;
          const hook = afterSave ? 'TaskCreated' : 'TaskCompleted', { domain, fingerprint } = afterSave ? createdModel : model;
          const source = {
            language: 'keir/3', name: 'packing-slip', entrypoint: hook, domain: { ...domain, fingerprint },
            steps: [
              { id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
              { id: 'match', let: cel(twoArms
                ? `("packed" in source.tags && ${packed}) || ("loose" in source.tags && ${loose})`
                : `"packed" in source.tags && ${comparison}`) },
              { id: 'followup', when: 'match', call: 'tasks.create',
                args: { projectId: cel('source.projectId'), title: { literal: priorityParityTitle } } },
            ], return: { record: { status: cel('match ? "CREATED" : "NO_OP"') } },
          };
          const followup = { project: 'SAME_PROJECT', title: priorityParityTitle, priority: 'normal', notes: '',
            tags: [], dueAt: null, linked: false, assigneeId: null };
          const rows = [
            ['low', [], null], ['normal', [], null], ['high', [], null],
            ['low', ['packed'], followup], ['normal', ['packed'], null], ['high', ['packed'], followup],
          ];
          if (twoArms) {
            rows.splice(2, 1, ['low', ['loose'], repeated ? followup : null], ['normal', ['loose'], repeated ? null : followup]);
            if (!repeated || mode.endsWith(' complete')) rows.splice(4, 0, ['high', ['loose'], followup]);
          }
          const cases = rows.map(([priority, tags, expect], i) => ({ id: `packing-${i}`, priority, tags, expect, title: 'Inspect packing',
            openTitles: [], occurredAt }));
          if (mode === 'missing high witness') cases.pop();
          if (mode === 'arms no packed high' || mode === 'arms no loose high') {
            const tag = mode.split(' ')[2];
            cases.splice(cases.findIndex(c => c.priority === 'high' && c.tags.includes(tag)), 1);
          }
          const completion = { bindings: { TaskBeforeCreate: null, TaskCreated: null, TaskBeforeComplete: null, TaskCompleted: null,
            [hook]: JSON.stringify(source) }, cases: { [hook]: cases } };
          if (afterSave && (retainedMixed || mode === 'arms direct')) {
            const done = structuredClone(source);
            done.entrypoint = 'TaskCompleted';
            done.domain = { ...model.domain, fingerprint: model.fingerprint };
            done.steps[1].let.cel = '"packed" in source.tags && source.priority != "normal"';
            completion.bindings.TaskCompleted = JSON.stringify(done);
            completion.cases.TaskCompleted = cases.filter(row => !row.tags.includes('loose'));
          }
          if (mode === 'mixed') {
            const { bindings, cases } = beforeCreateOffer(beforeCreateModel, projectId);
            const guard = JSON.parse(bindings.TaskBeforeCreate);
            guard.steps[0].let.cel = 'input.priority == "high" || pause.matches';
            guard.steps.unshift({ id: 'pause', call: 'tasks.openMatch', args: { projectId: cel('input.projectId'), title: { literal: pausedTitle } } });
            const [deny, allow] = cases;
            completion.bindings.TaskBeforeCreate = JSON.stringify(guard);
            completion.cases.TaskBeforeCreate = [allow, { ...allow, priority: 'high', expect: deny.expect },
              { ...allow, openTitles: [pausedTitle], expect: deny.expect }];
          }
          return propose(composedOffer(completion, projectId));
        }
        if (user.currentUserMessage.startsWith(pausedRequest)) {
          const offer = beforeCreateOffer(beforeCreateModel, projectId);
          const guard = JSON.parse(offer.bindings.TaskBeforeCreate);
          const wrong = user.currentUserMessage.endsWith('wrong AND');
          // Reuse the one observation in two branches. Each row still records one native read.
          guard.steps[0].let.cel = wrong ? '(input.priority == "high" && pause.matches) || (pause.matches && input.priority == "high")'
            : '(input.priority == "high" || pause.matches) && (pause.matches || input.priority == "high")';
          guard.steps.unshift({ id: 'pause', call: 'tasks.openMatch', args: { projectId: cel('input.projectId'), title: { literal: pausedTitle } } });
          guard.return.record.message = cel(`blocked ? ${JSON.stringify(pausedCorrection)} : ""`);
          offer.bindings.TaskBeforeCreate = JSON.stringify(guard);
          const allow = { decision: 'ALLOW', message: '' }, deny = { decision: 'DENY', message: pausedCorrection };
          const baseline = { ...offer.cases[0], openTitles: [pausedTitle.toLowerCase()], expect: allow };
          offer.cases = [
            baseline,
            { ...baseline, priority: 'high', expect: deny },
            { ...baseline, openTitles: [...baseline.openTitles, pausedTitle], expect: deny },
            { ...baseline, priority: 'high', openTitles: [...baseline.openTitles, pausedTitle], expect: deny },
          ];
          return propose(composedOffer(offer, projectId));
        }
         if (user.currentUserMessage.startsWith(pairedFieldsRequest)) {
           const offer = beforeCreateOffer(beforeCreateModel, projectId);
           const guard = JSON.parse(offer.bindings.TaskBeforeCreate);
           guard.steps[0].let.cel = '(input.hasNotes && !input.hasDueDate) || (!input.hasNotes && input.hasDueDate)';
           guard.return.record.message = cel(`blocked ? ${JSON.stringify(pairedFieldsCorrection)} : ""`);
           offer.bindings.TaskBeforeCreate = JSON.stringify(guard);
           const allow = { decision: 'ALLOW', message: '' }, deny = { decision: 'DENY', message: pairedFieldsCorrection };
           const baseline = { ...offer.cases[0], expect: allow };
           offer.cases = [
             baseline,
             { ...baseline, hasNotes: true, expect: deny },
             { ...baseline, hasDueDate: true, expect: deny },
             { ...baseline, hasNotes: true, hasDueDate: true },
           ];
           if (user.currentUserMessage.endsWith('missing due-date witness')) offer.cases.length = 2;
           if (user.currentUserMessage.endsWith('wrong decision')) offer.cases[1].expect = allow;
           return propose(composedOffer(offer, projectId));
         }
        if (user.currentUserMessage.startsWith(catalogRequest)) {
          const offer = beforeCreateOffer(beforeCreateModel, projectId);
          const guard = JSON.parse(offer.bindings.TaskBeforeCreate);
          guard.steps[0].let.cel = '(input.priority == "high" && !input.hasNotes) || "blocked" in input.tags';
          guard.return.record.message = cel(`blocked ? ${JSON.stringify(catalogCorrection)} : ""`);
          offer.bindings.TaskBeforeCreate = JSON.stringify(guard);
          const [, allow] = offer.cases;
          const baseline = { ...allow, tags: ['intake'], hasNotes: false };
          const deny = { decision: 'DENY', message: catalogCorrection };
          const guards = [
            baseline,
            { ...baseline, id: 'high', priority: 'high', expect: deny },
            { ...baseline, id: 'high-with-notes', priority: 'high', hasNotes: true },
            { ...baseline, id: 'blocked-tag', tags: ['intake', 'blocked'], expect: deny },
          ];
          const completion = {
            language: 'keir/3', name: 'unarchived-followup', domain: { ...model.domain, fingerprint: model.fingerprint },
            entrypoint: 'TaskCompleted', steps: [
              { id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
              { id: 'applies', let: cel('!("archived" in source.tags)') },
              { id: 'followup', call: 'tasks.create', when: 'applies', args: { projectId: cel('source.projectId'), title: { literal: catalogTaskTitle } } },
            ], return: { record: { status: cel('applies ? "CREATED" : "NO_OP"') } },
          };
          const source = { id: 'unarchived', title: 'Inspect delivery', priority: 'normal', openTitles: [], occurredAt, tags: ['archived-copy'],
            expect: { project: 'SAME_PROJECT', title: catalogTaskTitle, priority: 'normal', notes: '', tags: [], dueAt: null, linked: false, assigneeId: null } };
          const completions = [source, { ...source, id: 'archived', tags: ['archived-copy', 'archived'], expect: null }];
          const mode = user.currentUserMessage.slice(catalogRequest.length).trim();
          if (mode === 'missing guard witness') guards.pop();
          if (mode === 'missing tag witness') completions[1].title = 'A different source fact';
          if (mode === 'wrong denial') guards[1].expect = { ...deny, message: 'Wrong correction.' };
          if (mode === 'wrong follow-up') source.expect.title = 'Wrong follow-up';
          return propose(composedOffer({ bindings: { ...offer.bindings, TaskCompleted: JSON.stringify(completion) },
            cases: { TaskBeforeCreate: guards, TaskCompleted: completions } }, projectId));
        }
        if (user.currentUserMessage.startsWith(eightTagRequest)) {
          const tags = Array.from({ length: 8 }, (_, i) => `receipt-${i + 1}`);
          const { domain, fingerprint } = model;
          const hook = 'TaskCompleted';
          const source = { language: 'keir/3', name: 'receipt-review', domain: { ...domain, fingerprint }, entrypoint: hook,
            steps: [
              { id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
              { id: 'applies', let: cel(tags.map(tag => `"${tag}" in source.tags`).join(' || ')) },
              { id: 'followup', call: 'tasks.create', when: 'applies',
                args: { projectId: cel('source.projectId'), title: { literal: stockTitle } } },
            ], return: { record: { status: cel('applies ? "CREATED" : "NO_OP"') } } };
          const input = { title: 'Inspect delivery', priority: 'normal', openTitles: [], occurredAt };
          const expected = { project: 'SAME_PROJECT', title: stockTitle, priority: 'normal', notes: '', tags: [],
            dueAt: null, linked: false, assigneeId: null };
          const cases = tags.map(tag => ({ ...input, id: tag, tags: [tag], expect: expected }));
          if (user.currentUserMessage.endsWith('missing')) cases.pop();
           if (user.currentUserMessage.endsWith('wrong')) cases[0].expect = { ...expected, title: 'Wrong follow-up' };
          cases.push({ ...input, id: 'skip', tags: [], expect: null });
          return propose(composedOffer({ bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null, TaskCreated: null,
            [hook]: JSON.stringify(source) }, cases }, projectId));
        }
       const grouped = user.currentUserMessage.startsWith(groupedLookupRequest);
       const disjunction = grouped || user.currentUserMessage === orLookupRequest;
       if (disjunction || [true, false].some(create => user.currentUserMessage === positiveLookupRequest(create))) {
         const create = disjunction || user.currentUserMessage === positiveLookupRequest(true);
         const hook = create ? 'TaskCompleted' : 'TaskCreated';
         const { domain, fingerprint } = create ? model : createdModel;
         const status = create ? 'CREATED' : 'UPDATED';
         const source = { language: 'keir/3', name: 'stock-check', domain: { ...domain, fingerprint }, entrypoint: hook,
           steps: [
             { id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
             { id: 'lookup', call: 'tasks.openMatch', args: { projectId: cel('source.projectId'), title: { literal: restockTitle } } },
             { id: 'applies', let: cel(`${grouped ? '(source.priority == "high" && "stock" in source.tags)' : 'source.priority == "high"'}
               ${disjunction ? '||' : '&&'} lookup.matches`) },
             { id: 'change', when: 'applies', call: create ? 'tasks.create' : 'tasks.update',
               args: create ? { projectId: cel('source.projectId'), title: { literal: stockTitle } } : { addTag: { literal: 'count' } } },
           ], return: { record: { status: cel(`applies ? "${status}" : "NO_OP"`) } } };
         const input = { title: 'Inspect delivery', priority: 'high', tags: [], occurredAt, sourceDueAt: null };
         const near = restockTitle + 's';
         const followup = { project: 'SAME_PROJECT', title: stockTitle, priority: 'normal', notes: '', tags: [], dueAt: null, linked: false, assigneeId: null };
         const cases = grouped ? [
           { ...input, id: 'priority-only', openTitles: [near], expect: null },
           { ...input, id: 'priority-and-tag', openTitles: [near], tags: ['stock'], expect: followup },
           { ...input, id: 'tag-only', openTitles: [near], tags: ['stock'], priority: 'low', expect: null },
           { ...input, id: 'lookup-only', openTitles: [near, restockTitle], priority: 'low', expect: followup },
           { ...input, id: 'both', openTitles: [near, restockTitle], tags: ['stock'], expect: followup },
           { ...input, id: 'neither', openTitles: [near], priority: 'low', expect: null },
         ] : disjunction ? [
           { ...input, id: 'priority-only', openTitles: [near], expect: followup },
           { ...input, id: 'lookup-only', openTitles: [near, restockTitle], priority: 'low', expect: followup },
           { ...input, id: 'both', openTitles: [near, restockTitle], expect: followup },
           { ...input, id: 'neither', openTitles: [near], priority: 'low', expect: null },
         ] : [
           { ...input, id: 'exact', openTitles: [near, restockTitle], expect: create ? followup : { sourceAfter: { priority: 'high', dueAt: null, tags: ['count'] } } },
           { ...input, id: 'near', openTitles: [near], expect: null },
           { ...input, id: 'lookup-only', openTitles: [near, restockTitle], priority: 'low', expect: null },
           { ...input, id: 'neither', openTitles: [near], priority: 'low', expect: null },
         ];
          if (user.currentUserMessage.endsWith(' (wrong expectation)')) cases[1].expect = { ...followup, title: 'Wrong follow-up' };
         if (user.currentUserMessage.endsWith(' (no independent lookup witness)')) cases.pop();
         return propose(composedOffer({ bindings: { TaskBeforeComplete: null, TaskBeforeCreate: null, TaskCreated: null, TaskCompleted: null,
           [hook]: JSON.stringify(source) }, cases }, projectId));
       }
       const lookupUpdateHook = ['TaskCreated', 'TaskCompleted'].find(hook => user.currentUserMessage === exactLookupUpdateRequest(hook));
       if (lookupUpdateHook) {
         const { id, title, projectId } = exactReference;
          return propose(exactLookupUpdateOffer(intakeProjects[0], intakeProjects[1],
            user.currentContext.exactTaskLookupUpdateModels[lookupUpdateHook], lookupUpdateHook, { id, title, projectId }));
       }
       const createHook = ['TaskCreated', 'TaskCompleted'].find(hook => user.currentUserMessage === exactCreateRequest(hook));
       if (createHook) {
         const { id, title, projectId } = exactReference;
          return propose(exactCreateOffer(
            user.currentContext.exactTaskCreateModels[createHook], createHook, intakeProjects[0], projectId, { id, title, projectId }, intakeProjects[0]));
       }
       if (user.currentUserMessage === negatedTagRequest) {
         const { id, title, projectId } = exactReference;
         const offer = exactReadOffer(intakeProjects[0], { id, title, projectId }, user.currentContext.ownedBeforeCreateModel, 'TaskBeforeCreate');
         const rule = JSON.parse(offer.bindings.TaskBeforeCreate);
         rule.steps.at(-1).let.cel = '!("ready" in reference.tags)';
         offer.bindings.TaskBeforeCreate = JSON.stringify(rule);
         const [missing, present] = offer.cases.TaskBeforeCreate;
         present.referenceTasks[0].priority = missing.referenceTasks[0].priority;
         present.referenceTasks[0].tags = ['ready'];
          return propose(offer);
       }
       const exactHook = ['TaskCreated', 'TaskCompleted', 'TaskBeforeCreate'].find(hook => user.currentUserMessage === exactReadRequest(hook));
       if (exactHook) {
         const { id, title, projectId } = exactReference;
         const ctx = user.currentContext;
          return propose(exactReadOffer(intakeProjects[0], { id, title, projectId },
            exactHook === 'TaskBeforeCreate' ? ctx.ownedBeforeCreateModel : ctx.exactTaskUpdateModels[exactHook], exactHook, projectId));
       }
       const ownedUpdateHook = ['TaskCreated', 'TaskCompleted'].find(hook => user.currentUserMessage === ownedLookupUpdateRequest(hook));
       if (ownedUpdateHook)
          return propose(ownedLookupUpdateOffer(intakeProjects[0], intakeProjects[1], user.currentContext.ownedProjectUpdateModels[ownedUpdateHook], ownedUpdateHook));
       if (user.currentUserMessage === ownedProjectRequest)
          return propose(ownedProjectOffer(user.currentContext.ownedProjectModels.TaskCompleted, 'TaskCompleted', intakeProjects[0], intakeProjects[1]));
        if (user.currentUserMessage === createdUpdateRequest)
           return propose(createdUpdateOffer(projectId, createdModel));
        const completionDue = teamScope ? sourceDueInstant : null;
        if (user.currentUserMessage === groupedUpdateRequest) {
          const hook = 'TaskCompleted';
          const offer = sourceUpdateOffer(projectId, user.currentContext.completionUpdateModel, hook);
          const source = JSON.parse(offer.bindings[hook]);
          source.steps[1].let = cel('"intake" in source.tags || source.priority == "low"');
          offer.bindings[hook] = JSON.stringify(source);
          const [changed, unchanged, skip] = offer.cases[hook];
          const baseline = { ...skip, priority: 'normal', tags: [] };
          offer.cases[hook] = [
            { ...changed, priority: 'normal' },
            unchanged,
            baseline,
            { ...baseline, id: 'priority-only', priority: 'low', expect: { sourceAfter: { priority: 'high', dueAt: null, tags: ['ready'] } } },
          ];
          return propose(offer);
        }
        if (user.currentUserMessage === completedUpdateRequest(completionDue))
          return propose(sourceUpdateOffer(projectId, user.currentContext.completionUpdateModel, 'TaskCompleted', completionDue));
        if ([fieldGateRequest, linkedGateRequest, replacementRequest].includes(user.currentUserMessage))
          return propose(teamGateOffer(projectId,
            { TaskBeforeCreate: beforeCreateModel, TaskCreated: createdModel, TaskCompleted: model, TaskBeforeComplete: beforeCompleteModel },
             user.currentUserMessage !== fieldGateRequest, user.currentUserMessage === replacementRequest ? replacementSuffix : ''));
       if ([afterSaveOnly, guardAndCompletion].includes(user.currentUserMessage)) {
         const offer = authoredTaskBundle(projectId, { TaskBeforeCreate: beforeCreateModel, TaskCreated: createdModel, TaskCompleted: model });
         if (user.currentUserMessage === afterSaveOnly) {
           offer.bindings.TaskBeforeCreate = offer.bindings.TaskCompleted = null;
         } else offer.bindings.TaskCreated = null;
          return propose(composedOffer(offer, projectId));
       }
       if (user.currentUserMessage === bundleRequest) {
         const offer = authoredTaskBundle(beforeCreateProjects[0].id,
           { TaskBeforeCreate: beforeCreateModel, TaskCreated: createdModel, TaskCompleted: model });
         const created = JSON.parse(offer.bindings.TaskCreated);
         const args = created.steps.at(-1).args;
         Object.assign(args, { title: cel('source.title + " check"'), dueAt: cel('input.occurredAt + duration("90s")'),
           priority: cel('source.priority'), tagsText: { literal: 'receipt-check, handoff-ready' },
           ...(teamScope && { parentTaskId: cel('input.taskId'), assigneeId: { literal: 'leo', type: 'UserId' } }) });
         created.steps.splice(1, 0, { id: 'lookup', call: 'tasks.openMatch',
           args: { projectId: cel('source.projectId'), title: { literal: 'Already checked' } } });
         created.steps[2].let.cel += ' && !lookup.matches';
         offer.bindings.TaskCreated = JSON.stringify(created);
         const hit = offer.cases.TaskCreated[0];
         hit.priority = 'high';
         Object.assign(hit.expect, { title: 'File the receipt check', dueAt: '2026-05-10T12:01:30.417Z', priority: 'high',
           tags: ['receipt-check', 'handoff-ready'], linked: teamScope, assigneeId: teamScope ? 'leo' : null });
         offer.cases.TaskCreated[1] = { ...hit, id: 'already-open', openTitles: ['Already checked'], expect: null };
         const completed = JSON.parse(offer.bindings.TaskCompleted);
         completed.steps.at(-1).args.dueAt = cel('input.occurredAt + duration("120s")');
         offer.bindings.TaskCompleted = JSON.stringify(completed);
         offer.cases.TaskCompleted[0].expect.dueAt = '2026-05-10T12:02:00.417Z';
          return propose(composedOffer(offer, projectId));
       }
        if (user.currentUserMessage === guardRequest) return propose(composedOffer(beforeCreateOffer(beforeCreateModel, projectId), projectId));
       if (user.currentUserMessage === exactProjectGuard) {
         const [first, second] = intakeProjects;
         const args = beforeCreateOffer(beforeCreateModel, first);
         const source = JSON.parse(args.bindings.TaskBeforeCreate);
         source.steps[0].let.cel += ' && input.projectId == chosenProject';
         source.steps.unshift({ id: 'chosenProject', let: { literal: first, type: 'ProjectId' } });
         args.bindings.TaskBeforeCreate = JSON.stringify(source);
         Object.assign(args.cases[1], { projectId: second, hasNotes: false });
          return propose(composedOffer(args, projectId));
       }
      if (!offer) return { ...text, calls: [], continuation: 'only-for-this-turn' };
      if (edited) {
         assert.equal(priorOffer.stages[0].conditions[0].value, teamScope ? 'Dispatch' : 'Archive');
         if (currentRule) assert.equal(currentRule.stages[0].title.value, 'Initial check');
      }
      const existingTitle = teamScope ? 'Dispatch' : 'Archive';
      const tags = teamScope ? ['ready'] : ['review'];
      const title = edited ? 'Queue check' : 'Initial check';
      const steps = [
        { id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
        { id: 'matches', let: cel(`source.title == "${existingTitle}" && "${tags[0]}" in source.tags`) },
        { id: 'followup', call: 'tasks.create', when: 'matches', args: { projectId: cel('source.projectId'), title: { literal: title },
          dueAt: cel(`input.occurredAt + duration("${teamScope ? 172800 : 3600}s")`),
          ...(teamScope && { parentTaskId: cel('input.taskId'), assigneeId: { literal: 'leo', type: 'UserId' } }),
        } },
      ];
      const source = { language: 'keir/3', name: 'completion-queue', domain: { ...model.domain, fingerprint: model.fingerprint },
        entrypoint: 'TaskCompleted', steps, return: { record: { status: cel('matches ? "CREATED" : "NO_OP"') } } };
      const placement = { linked: teamScope, assigneeId: teamScope ? 'leo' : null };
      if (handoff) {
        const { args } = steps[2];
        Object.assign(args, handoffArgs);
        delete args.dueAt;
        steps.splice(1, 2, { id: 'followup', call: 'tasks.create', args });
        source.return.record.status = { literal: 'CREATED' };
      }
      if (lookup) {
        steps.splice(1, 2,
          { id: 'lookup', call: 'tasks.openMatch', args: { projectId: cel('source.projectId'), title: { literal: lookupTitle } } },
          { id: 'matches', let: cel('!lookup.matches') },
          { id: 'followup', call: 'tasks.create', when: 'matches',
            args: { projectId: cel('source.projectId'), title: { literal: createdTitle } } });
      }
      if (update || changeDue || addTag) {
        steps.splice(1, 2,
          { id: 'matches', let: cel(addTag ? `source.priority == "low" && ${tagGuard.map(tag => `${JSON.stringify(tag)} in source.tags`).join(' && ')} && !has(source.dueAt)`
            : changeDue ? 'source.title == "Return samples" && source.priority == "low"' : '"urgent" in source.tags') },
          { id: 'updated', call: 'tasks.update', when: 'matches', args: addTag ? { addTag: { literal: ' CAFE\u0301 ' } } : changeDue
            ? clearDue ? { clearDue: { literal: true } } : { dueAt: cel(`timestamp("${sourceDueInstant}")`) }
            : { priority: { literal: 'high' } } });
        source.return.record.status = cel('matches ? "UPDATED" : "NO_OP"');
      }
      const oldDue = clearDue ? sourceDueInstant : null, newDue = clearDue ? null : sourceDueInstant;
        return propose(composedOffer({
        bindings: { TaskBeforeComplete: null, TaskBeforeCreate: null, TaskCreated: null, TaskCompleted: JSON.stringify(source) },
        cases: addTag ? [
          { id: 'change', title: 'Archive sample', tags: tagInput, occurredAt, priority: 'low', openTitles: [], sourceDueAt: null,
            expect: { sourceTags: [...tagInput, 'café'] } },
          { id: 'dated', title: 'Archive sample', tags: tagInput, occurredAt, priority: 'low', openTitles: [], sourceDueAt: sourceDueInstant, expect: null },
           { id: 'other-priority', title: 'Archive sample', tags: tagInput, occurredAt, priority: 'normal', openTitles: [], sourceDueAt: null, expect: null },
           ...tagGuard.map((tag, i) => ({ id: `missing-tag-${i}`, title: 'Archive sample', tags: tagInput.filter(value => value !== tag),
             occurredAt, priority: 'low', openTitles: [], sourceDueAt: null, expect: null })),
          { id: 'equal', title: 'Archive sample', tags: ['café', ...tagGuard], occurredAt, priority: 'low', openTitles: [], sourceDueAt: null,
            expect: { sourceTags: ['café', ...tagGuard] } },
        ] : changeDue ? [
          { id: 'change', title: 'Return samples', tags: [], occurredAt, priority: 'low', openTitles: [], sourceDueAt: oldDue, expect: { sourceDueAt: newDue } },
          { id: 'equal', title: 'Return samples', tags: [], occurredAt, priority: 'low', openTitles: [], sourceDueAt: newDue, expect: { sourceDueAt: newDue } },
          { id: 'skip', title: 'Return samples', tags: [], occurredAt, priority: 'high', openTitles: [], sourceDueAt: oldDue, expect: null },
        ] : update ? [
          { id: 'change', title: 'Send summary', tags: ['urgent'], occurredAt, priority: 'normal', openTitles: [], expect: { sourcePriority: 'high' } },
          { id: 'equal', title: 'Send summary', tags: ['urgent'], occurredAt, priority: 'high', openTitles: [], expect: { sourcePriority: 'high' } },
          { id: 'skip', title: 'Send summary', tags: [], occurredAt, priority: 'normal', openTitles: [], expect: null },
        ] : lookup ? [
          { id: 'miss', title: 'Finish  dispatch\u200B', tags: [], occurredAt, priority: 'normal', openTitles: nearTitles,
            expect: { title: createdTitle, project: 'SAME_PROJECT', notes: '', tags: [], priority: 'normal', dueAt: null, linked: false, assigneeId: null } },
          { id: 'hit', title: 'Finish  dispatch\u200B', tags: [], occurredAt, priority: 'normal', openTitles: [...nearTitles, lookupTitle], expect: null },
        ] : handoff ? [{ id: 'handoff', title: 'Pack samples', tags: [], occurredAt, priority: 'normal', openTitles: [],
          expect: { ...handoffExpected, ...placement } }]
          : [{ id: 'matching', title: existingTitle, tags, occurredAt, priority: 'normal', openTitles: [], expect: { title, ...placement, project: 'SAME_PROJECT',
            notes: '', tags: [], priority: 'normal',
            dueAt: teamScope ? '2026-03-09T16:00:00.417Z' : `2026-03-07T17:00:00.${dueMismatch ? '418' : '417'}Z` } },
        { id: 'near-miss', title: existingTitle, tags: tags.map(tag => tag + 's'), occurredAt, priority: 'normal', openTitles: [], expect: null }],
        }, projectId));
    } }),
  } };
  async function start(database, factory = createApp) {
    const app = await factory({ ...options, db: database });
    await app.listen({ host: '127.0.0.1', port });
    return app;
  }
  const app = await start(db, appFactory);
  return { db, app, start, origin, team, intakeProjects, requests, repairs, compilations: () => compilations, writes: () => writes, awaiting: () => awaiting,
    hold: () => { let resolve; hold = new Promise(done => { resolve = done; }); return resolve; } };
}

async function signIn(request, host, userId) {
  const session = await (await request.get(host.origin + '/api/session')).json();
  const login = await request.post(host.origin + '/api/session', { data: { userId },
    headers: { origin: host.origin, 'x-session-context': session.contextToken } });
  expect(login.ok()).toBe(true);
  return { origin: host.origin, 'x-session-context': (await login.json()).contextToken };
}

async function enter(page, host, scope) {
  await page.goto(host.origin);
  await page.getByRole('button', { name: /Continue as Maya/ }).click();
  await page.getByRole('button', { name: 'Customizations', exact: true }).click();
  const project = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
  await page.getByLabel('Personal or Team project').selectOption(project);
  await page.getByRole('button', { name: 'New customization', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Customization Studio' })).toBeVisible();
  await expect(page.getByText(scope === 'TEAM' ? 'Fulfillment Team · Team admin' : 'Personal · Untitled customization')).toBeVisible();
}
async function send(page, text) {
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  await box.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(box).toHaveValue('');
}

test('Team business examples reopen at phone and desktop widths without another send', async ({ page, browser }) => {
  test.setTimeout(70_000);
  const { tideGaugeOffer, tideGaugeRequest, tideGaugeRevision } = await import('../fixtures/team-sequence-issuer.mjs');
  const { createApp: appFactory } = await teamBusinessModule(true, 'app');
  const unchecked = 'Show me the tide gauge proposal before I decide.';
  const host = await fixture({ appFactory, businessOffer(project, user) {
    const revised = user.currentUserMessage === tideGaugeRevision;
    const offer = tideGaugeOffer(project, revised, true);
    if (revised) {
      offer.orderedSequence.splice(0, 2, ...user.currentContext.currentRule.orderedSequence.slice(0, 2));
      const binding = offer.bindings.TaskCreated;
      const { domain, fingerprint } = user.currentContext.createdModel;
      binding.domain = { ...domain, fingerprint };
      const args = binding.steps.find(step => step.call === 'tasks.create').args;
      const [assignee] = args.splice(args.findIndex(arg => arg.name === 'assigneeId'), 1);
      assignee.value.type = null;
      args.splice(2, 0, assignee);
    }
    return offer;
  } });
  try {
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const openExamples = async panel => {
      await expect(panel.getByText(/Whole sequence checked/)).toBeVisible();
      const examples = panel.getByLabel('Ordered example');
      await expect(examples).toHaveCount(3);
      for (const group of await examples.all()) if (await group.getAttribute('open') === null) await group.locator('summary').click();
      await expect(examples.first()).toContainText('tries to complete linked task “Verify the tide gauge reading” for original “Inspect the tide gauge”');
      await expect(examples.first()).toContainText('No further task changes.');
      await expect(examples.first()).toContainText('Create follow-up “File the verified tide gauge reading”');
      return examples.allTextContents();
    };
    await enter(page, host, 'TEAM');
    const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
    // Read the real server response after the local compiler settles. Rebuilding
    // the earlier draft on each browser poll can starve the JVM on Windows.
    await page.route(url => url.href.startsWith(`${studio}?discussion=`), async route => {
      if (route.request().method() === 'GET') {
        await expect.poll(() => host.db.prepare(
          "SELECT count(*) AS n FROM authoring_conversations WHERE status='RUNNING'").get().n,
        { timeout: 20_000 }).toBe(0);
      }
      await route.continue();
    });
    const checkedExamples = [];
    for (const text of [unchecked, tideGaugeRequest, tideGaugeRevision]) {
      if (text !== unchecked) await page.getByRole('button', { name: 'New discussion', exact: true }).click();
      await send(page, text);
      await expect(proposal.getByText(/Whole-sequence check planned/)).toBeVisible({ timeout: 20_000 });
      if (text === unchecked) continue;
      await proposal.getByRole('button', { name: 'Confirm and check' }).click({ timeout: 20_000 });
      await saved.getByRole('button', { name: 'Approve this draft' }).click({ timeout: 20_000 });
      checkedExamples.push(await openExamples(saved));
    }
    const [originalExamples, revisedExamples] = checkedExamples;
    expect(originalExamples).not.toEqual(revisedExamples);
    const state = await page.context().storageState();
    for (const width of [390, 1440]) {
      const context = await browser.newContext({ storageState: state, viewport: { width, height: width === 390 ? 844 : 1000 },
        hasTouch: width === 390, isMobile: width === 390 });
      try {
        const reopened = await context.newPage();
        const posts = [];
        reopened.on('request', request => { if (request.method() === 'POST') posts.push(request.url()); });
        await reopened.goto(host.origin);
        await reopened.getByRole('button', { name: 'Customizations', exact: true }).click();
        await reopened.getByLabel('Personal or Team project').selectOption(host.team.id);
        await reopened.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
        const panel = reopened.getByRole('region', { name: 'Saved draft' });
        await expect(panel).toContainText(/Version 2/);
        await expect(panel.getByText('Approved · Off')).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
        expect(await openExamples(panel)).toEqual(revisedExamples);
        const history = reopened.getByRole('region', { name: 'Discussion history' });
        await reopened.getByRole('button', { name: 'History', exact: true }).click();
        await history.getByRole('button', { name: tideGaugeRequest.slice(0, 120), exact: true }).click();
        await expect(reopened.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
        const earlier = reopened.locator('details').filter({ has: reopened.locator('summary').filter({ hasText: /^Proposal from this turn$/ }) });
        await earlier.locator(':scope > summary').click();
        await expect(earlier.getByLabel('Ordered example')).toHaveCount(3);
        await expect(earlier.getByText('Checked examples', { exact: true })).toHaveCount(3);
        expect(await openExamples(earlier)).toEqual(originalExamples);
        await expect(earlier.getByText('Expected examples · Not checked', { exact: true })).toHaveCount(0);
        await expect(reopened.getByRole('region', { name: 'Saved draft' })).toHaveCount(0);
        await expect(reopened.getByRole('button', { name: 'Confirm and check' })).toHaveCount(0);
        await reopened.getByRole('button', { name: 'Return to discussion', exact: true }).click();
        await reopened.getByRole('button', { name: 'History', exact: true }).click();
        await history.getByRole('button', { name: unchecked, exact: true }).click();
        await expect(reopened.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
        await reopened.getByText('Proposal from this turn', { exact: true }).click();
        const uncheckedExamples = reopened.getByText('Expected examples · Not checked', { exact: true });
        await expect(uncheckedExamples.first()).toBeVisible();
        await expect(reopened.getByText('Checked examples', { exact: true })).toHaveCount(0);
        await expect(reopened.getByText(/Whole-sequence check planned/)).toBeVisible();
        expect(await reopened.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(posts).toEqual([]);
      } finally { await context.close(); }
    }
    expect(host.requests).toHaveLength(3);
  } finally { await host.app.close(); host.db.close(); }
});

function savedBundle(db, scope, projectId, revision) {
  if (scope === 'TEAM') {
    const row = db.prepare('SELECT manifest,source_bundle,artifacts FROM team_revisions WHERE revision_id=?').get(revision);
    const manifest = JSON.parse(row.manifest), source = JSON.parse(row.source_bundle), artifacts = JSON.parse(row.artifacts);
    return readTaskBundle(scope, projectId, source.sources, Object.fromEntries(Object.entries(manifest.hooks)
      .filter(([, pins]) => pins).map(([hook, pins]) => [hook, Buffer.from(artifacts[pins.artifactDigest])])), source.cases, manifest);
  }
  const { extension_id: extension } = db.prepare('SELECT extension_id FROM extension_revision_links WHERE revision_id=?').get(revision);
  return createLifecycle(db).taskBundleSource('maya', revision, extension);
}

function feasibilityPacket() {
  const { DAYMARK_FEASIBILITY_SKILL_PATH: skillPath, DAYMARK_FEASIBILITY_MANIFEST_PATH: manifestPath } = process.env;
  test.skip(!skillPath && !manifestPath, 'Stage the reviewed Core feasibility packet.');
  assert.ok(skillPath && manifestPath, 'Supply the verified skill and manifest paths.');
  const skillBytes = readFileSync(skillPath);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  expect(manifest).toMatchObject({ protocol: 'keir-authoring-discussion/1', edition: 1, bytes: 1842,
    sha256: '48ec0c5006843e0140e3ca8145d3e3cd971bd3a0cbe861b519633b5e5c8319d7' });
  return { skillBytes, manifest };
}

function studioPreparationPacket() {
  const { KEIR_PREPARATION_PACKET: directory, KEIR_PREPARATION_MANIFEST_DIGEST: manifestDigest } = process.env;
  test.skip(!directory && !manifestDigest, 'Stage the reviewed Core preparation packet.');
  assert.ok(directory && manifestDigest);
  const read = path => readFileSync(join(directory, path));
  return { manifestDigest, manifestBytes: read('docs/agents/keir-authoring-skill-v2.json'),
    skillBytes: read('docs/agents/keir-authoring-skill-v2.md'), referenceBytes: read('docs/specs/language.md'),
    toolBytes: read('authoring/prepare-candidate.mjs') };
}

test('Personal Studio checks and replaces a native task save rule from the pinned Core packet', async ({ page }) => {
  test.setTimeout(60_000);
  const preparation = studioPreparationPacket();
  const requests = [], candidates = [], receipts = [];
  const message = 'Add intake notes before saving.';
  const entrypoint = 'TaskBeforeCreate';
  const texts = ['Require intake notes for high-priority tasks.', 'Require intake notes for normal-priority tasks too.'];
  const occupiedRequest = 'Add a separate task save rule.';
  const authoring = {
    config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
      KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      const { currentContext, currentUserMessage } = JSON.parse(request.input.find(item => item.role === 'user').content);
      const occupied = currentUserMessage === occupiedRequest;
      const index = occupied ? 0 : texts.indexOf(currentUserMessage);
      assert.ok(index >= 0);
      assert.equal(request.instructions, `${preparation.skillBytes}\n\n${preparation.referenceBytes}`);
      assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
      const { entries, snapshot, base, isolation, prior } = currentContext;
      assert.equal(isolation.operations[0].id, 'tasks.add');
      assert.match(isolation.operations[0].description, /Personal/);
      assert.deepEqual(prior, index ? {
        draftVersion: 1, agreement: candidates[0].agreement, programs: candidates[0].programs, cases: candidates[0].cases,
      } : null);
      const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      assert.equal(declaration.domain.id, 'daymark.shared-before-create.personal');
      const model = declaration.model.digest;
      const cases = [['HighBlank', 'high', ''], ['HighWithNotes', 'high', 'Notes attached.'], ['NormalBlank', 'normal', '']]
        .map(([id, priority, notes]) => {
          const denied = !notes && (priority === 'high' || index === 1);
          return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.add', args: { title: id, priority, notes, tags: [], dueAt: null } }],
            expected: [{ step: 'Save', facts: { statusCode: denied ? 422 : 201, taskSaved: !denied, message: denied ? message : '' } }] };
        }).filter(item => !index || item.id === 'HighWithNotes');
      const source = JSON.stringify({ language: 'keir/3', name: 'intake-notes', entrypoint,
        domain: { ...declaration.domain, fingerprint: model },
        steps: [{ id: 'blocked', let: { cel: index ? 'input.priority != "low" && !input.hasNotes' : 'input.priority == "high" && !input.hasNotes' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { literal: message } } },
      }, null, 2) + '\n';
      const candidate = { snapshot, base, agreement: { outcomes: [currentUserMessage], exclusions: ['Low-priority tasks are unchanged.'] },
        programs: [{ model, entrypoint, source }], cases };
      if (!occupied) candidates.push(candidate);
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [{ type: 'function_call', name: 'prepare_candidate', call_id: `personal-${index}`, arguments: JSON.stringify({ candidate: JSON.stringify(candidate) }) }] });
    },
  };
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-personal-cutover-'));
  const open = preparationDirectory => start({ directory, port, preparationDirectory, authoring });
  let host;
  try {
    host = await open(process.env.KEIR_PREPARATION_PACKET);
    await enter(page, host, 'PERSONAL');
    const projectId = taskService(host.db).listProjects('maya').find(project => project.mode === 'PERSONAL').id;
    const selected = () => host.db.prepare("SELECT revision_id,generation,binding_pins FROM extension_selections WHERE owner_id='maya' AND hook_id=?").get(entrypoint);
    const unrelated = () => host.db.prepare("SELECT * FROM extension_selections WHERE owner_id='maya' AND hook_id<>? ORDER BY hook_id").all(entrypoint);
    const otherSlots = unrelated();
    let { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = () => ({ origin: host.origin, 'x-session-context': contextToken });
    const nativeSave = async (priority, notes, status) => {
      const result = await page.request.post(`${host.origin}/api/tasks`, { data: { projectId, title: 'Receive a delivery', priority, notes },
        headers: { ...headers(), 'x-task-create-id': randomUUID() } });
      expect(result.status(), await result.text()).toBe(status);
      if (status === 422) expect((await result.json()).message).toBe(message);
    };
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    let path, extensionId;
    for (const [index, text] of texts.entries()) {
      const base = selected();
      await send(page, text);
      await expect(proposal.getByText('Expected examples · Not checked')).toBeVisible({ timeout: 15_000 });
      const taskCount = host.db.prepare('SELECT count(*) AS n FROM tasks').get().n;
      const confirmed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/confirm'));
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      const response = await confirmed;
      expect(response.status(), await response.text()).toBe(200);
      const input = response.request().postDataJSON(), { conversation } = await response.json();
      path = response.url().replace(/\/confirm$/, '');
      extensionId = decodeURIComponent(new URL(path).pathname.split('/').at(-1)).slice('PERSONAL:'.length);
      const receipt = conversation.confirmation;
      expect(receipt).toMatchObject({ status: 'CHECKED', draftVersion: index + 1, eligible: true });
      receipts.push({ input, receipt });
      expect(selected()).toEqual(base);
      expect(host.db.prepare('SELECT count(*) AS n FROM tasks').get().n).toBe(taskCount);
      const candidateProof = host.db.prepare('SELECT payload FROM extension_evidence WHERE id=?').get(receipt.evidenceId);
      const withoutInvocations = JSON.parse(candidateProof.payload);
      delete withoutInvocations.cases.at(-1).invocations;
      delete withoutInvocations.cases.at(-1).invocationDigest;
      host.db.prepare('UPDATE extension_evidence SET payload=? WHERE id=?').run(JSON.stringify(withoutInvocations), receipt.evidenceId);
      try {
        expect((await (await page.request.get(path, { headers: headers() })).json()).review).toMatchObject({ eligible: false, token: null });
        const refused = await page.request.post(`${path}/approve`, { headers: headers(), data: { token: (await response.json()).review.token } });
        expect(refused.status()).toBe(409);
      } finally {
        host.db.prepare('UPDATE extension_evidence SET payload=? WHERE id=?').run(candidateProof.payload, receipt.evidenceId);
      }
      const replay = await page.request.post(`${path}/confirm`, { data: input, headers: headers() });
      expect((await replay.json()).conversation.confirmation).toEqual(receipt);
      if (index) {
        await nativeSave('high', '', 422);
        await nativeSave('normal', '', 201);
      }
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      expect(selected()).toEqual(base);
      await nativeSave('normal', '', 201);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      const active = selected();
      expect(active).toMatchObject({ revision_id: receipt.revisionId, generation: base.generation + 1 });
      expect(JSON.parse(active.binding_pins)).toMatchObject({ hook: entrypoint, approvedEvidenceId: receipt.evidenceId });
      await nativeSave('high', '', 422);
      await nativeSave('high', 'Notes attached.', 201);
      await nativeSave('normal', '', index ? 422 : 201);
      if (!index) {
        const blank = await page.request.post(`${host.origin}/api/shared-studio/new-personal`,
          { data: { operationId: randomUUID() }, headers: headers() });
        const otherId = (await blank.json()).extensionId;
        const other = `${host.origin}/api/shared-studio/PERSONAL:${otherId}`;
        const turn = await page.request.post(`${other}/turn`, { headers: headers(),
          data: { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: occupiedRequest } });
        expect(turn.status()).toBe(200);
        await expect.poll(async () => (await (await page.request.get(other, { headers: headers() })).json()).conversation)
          .toMatchObject({ status: 'BLOCKED', blockedBy: 'Untitled customization', offer: null });
        const otherStudio = await page.context().newPage();
        try {
          await otherStudio.goto(`${host.origin}/#customization=${otherId}`);
          await expect(otherStudio.getByText(/Untitled customization.*already in use for this hook/)).toBeVisible();
          await expect(otherStudio.getByText('No rule is on for this slot.')).toHaveCount(0);
        } finally { await otherStudio.close(); }
        expect(selected()).toEqual(active);
        expect(requests).toHaveLength(2);
      }
    }
    const active = selected();
    expect(requests).toHaveLength(3);
    expect(host.db.prepare('SELECT count(*) AS n FROM extension_evidence').get().n).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
    expect(unrelated()).toEqual(otherSlots);
    await host.close();
    host = await open(null);
    ({ 'x-session-context': contextToken } = await signIn(page.request, host, 'maya'));
    expect(selected()).toEqual(active);
    await nativeSave('normal', '', 422);
    await nativeSave('normal', 'Notes attached.', 201);
    const studio = await page.request.get(path, { headers: headers() });
    expect(await studio.json()).toMatchObject({ availability: { available: false }, review: { draftVersion: 2, on: true } });
    const read = ({ runId, expectedVersion, offerDigest }) =>
      page.request.get(`${path}/discussions/confirmation?${new URLSearchParams({ runId, expectedVersion: String(expectedVersion), offerDigest })}`, { headers: headers() });
    for (const [index, { input, receipt }] of receipts.entries()) {
      const recovered = await read(input);
      expect(recovered.status(), await recovered.text()).toBe(200);
      expect((await recovered.json()).recoveredConfirm).toEqual({
        runId: input.runId, expectedVersion: input.expectedVersion, receipt: { ...receipt, offerDigest: input.offerDigest },
      });
      const source = await page.request.get(`${host.origin}/api/extensions/${extensionId}/revisions/${receipt.revisionId}`, { headers: headers() });
      expect((await source.json()).sourceBundle).toMatchObject({ programs: candidates[index].programs, cases: candidates[index].cases });
    }
    expect((await read({ ...receipts[0].input, offerDigest: `sha256:${'0'.repeat(64)}` })).status()).toBe(404);
    expect((await read({ ...receipts[0].input, expectedVersion: receipts[1].input.expectedVersion })).status()).toBe(404);
    const priorOffer = await page.request.post(`${path}/confirm`, { data: receipts[0].input, headers: headers() });
    expect(priorOffer.status()).toBe(409);
    const { review } = await studio.json();
    const off = await page.request.post(`${path}/disable`, { data: { token: review.disableToken }, headers: headers() });
    expect((await off.json()).review).toMatchObject({ on: false, approved: true, eligible: true, selectionChanged: true, token: null });
    await nativeSave('normal', '', 201);
    expect(requests).toHaveLength(3);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('Studio prepares, checks, and replaces a Team mini-app from the pinned Core packet', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const preparation = studioPreparationPacket();
  const instructions = `${preparation.skillBytes.toString('utf8')}\n\n${preparation.referenceBytes.toString('utf8')}`;
  const first = 'In this Team project, require notes when someone adds a high-priority task. If the notes are blank, don’t save the task and show “Add handoff notes before saving.” Leave other priorities alone.';
  const second = 'Require those handoff notes for normal-priority tasks too. Keep the same message and leave low-priority tasks alone.';
  const message = 'Add handoff notes before saving.';
  const entrypoint = 'TaskBeforeCreate', requests = [], authored = [], repairs = [];
  const examples = [
    ['HighBlank', 'high', '', true],
    ['HighWithNotes', 'high', 'Notes attached.', false],
    ['NormalBlank', 'normal', '', false],
    ['LowBlank', 'low', '', false],
  ];
  async function fetchImpl(_, { body }) {
    const request = JSON.parse(body);
    requests.push(request);
    const envelope = JSON.parse(request.input.find(item => item.role === 'user').content);
    const revision = envelope.currentUserMessage === second;
    assert.ok(revision || envelope.currentUserMessage === first);
    assert.equal(request.instructions, instructions);
    const previous = request.input.findLast(item => item.type === 'function_call_output');
    let args;
    if (!previous) {
      assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
      const { entries, snapshot, base, isolation, prior } = envelope.currentContext;
      assert.equal(isolation.operations[0].id, 'tasks.add');
      const declaration = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      const model = declaration.model.digest;
      const unchanged = revision ? JSON.parse(prior.programs[0].source) : null;
      const source = {
        language: 'keir/3', name: 'handoff-notes', entrypoint, domain: { ...declaration.domain, fingerprint: model },
        steps: [{ id: 'blocked', let: { cel: revision
          ? '(input.priority == "high" || input.priority == "normal") && !input.hasNotes'
          : 'input.priority == "high" && !input.hasNotes' } }],
        return: { record: { decision: { cel: 'blocked ? "DENY" : "ALLOW"' }, message: { literal: message } } },
      };
      if (revision) assert.deepEqual(source.return, unchanged.return);
      const cases = examples.map(([id, priority, notes, deny]) => {
        const denied = deny || revision && priority === 'normal';
        return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.add',
          args: { title: id, priority, notes, tags: [], dueAt: null } }],
        expected: [{ step: 'Save', facts: denied
          ? { statusCode: 422, taskSaved: false, message }
          : { statusCode: 201, taskSaved: true, message: '' } }] };
      });
      if (revision) assert.deepEqual(prior.cases.filter(c => c.id !== 'NormalBlank'), cases.filter(c => c.id !== 'NormalBlank'));
      const candidate = { snapshot, base,
        agreement: { outcomes: [`Require handoff notes for ${revision ? 'high- and normal-priority' : 'high-priority'} tasks.`],
          exclusions: [revision ? 'Low-priority tasks are unchanged.' : 'Normal- and low-priority tasks are unchanged.'] },
        programs: [{ model, entrypoint, source: JSON.stringify(source, null, 2) + '\n' }], cases };
      authored.push(candidate);
      if (!revision) {
        source.return.record.message.type = 'ProjectId';
        args = { candidate: JSON.stringify({ ...candidate, programs: [{ ...candidate.programs[0], source: JSON.stringify(source) }] }) };
      } else args = { candidate: JSON.stringify(candidate) };
    } else {
      const output = JSON.parse(previous.output);
      assert.equal(previous.call_id, 'initial-candidate');
      repairs.push(output);
      assert.equal(output.remainingAttempts, 1);
      assert.equal(output.saved, false);
      assert.deepEqual(output.diagnostics, [{ code: 'NOMINAL_MISMATCH', path: '/programs/0/source/return/record/message' }]);
      assert.match(output.next, /requires String.*Remove the type annotation/);
      assert.deepEqual(request.tools.map(tool => tool.name), ['prepare_candidate']);
      assert.equal(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n, 0);
      args = { candidate: JSON.stringify(authored[0]) };
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
      output: [{ type: 'function_call', name: 'prepare_candidate',
        call_id: previous ? 'corrected-candidate' : 'initial-candidate', arguments: JSON.stringify(args) }] });
  }
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-studio-cutover-'));
  let host;
  try {
    host = await start({ directory, port, preparationDirectory: process.env.KEIR_PREPARATION_PACKET, authoring: {
      config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
        KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
      fetchImpl,
    } });
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const projectId = host.team.id;
    const selected = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(projectId);
    const count = table => host.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id=?`).get(projectId).n;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const nativeSave = async (priority, notes, status) => {
      const before = [count('tasks'), count('team_admissions')];
      const result = await page.request.post(`${host.origin}/api/tasks`, { data: { projectId, title: 'Receive a delivery', priority, notes },
        headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': randomUUID() } });
      expect(result.status(), await result.text()).toBe(status);
      if (status === 422) expect((await result.json()).message).toBe(message);
      expect([count('tasks'), count('team_admissions')]).toEqual(before.map(n => n + Number(status === 201)));
    };
    const receipts = [];
    for (const [index, text] of [first, second].entries()) {
      const base = selected();
      const nativeCounts = [count('tasks'), count('team_admissions')];
      await send(page, text);
      await expect(proposal.getByText('Expected examples · Not checked')).toBeVisible({ timeout: 15_000 });
      expect(count('team_revisions')).toBe(index);
      const confirmation = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/confirm'));
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      const confirmRequest = await confirmation, confirmInput = confirmRequest.postDataJSON();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
      expect(host.db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE run_id=? AND kind='provider'")
        .get(confirmInput.runId).n).toBe(index === 0 ? 2 : 1);
      expect(selected()).toEqual(base);
      expect([count('tasks'), count('team_admissions')]).toEqual(nativeCounts);
      const ledger = JSON.parse(host.db.prepare('SELECT view FROM authoring_conversations WHERE run_id=?').get(confirmInput.runId).view);
      const receipt = ledger.confirmation;
      expect(receipt).toMatchObject({ status: 'CHECKED', draftVersion: index + 1, eligible: true });
      expect(ledger.confirmationDigest).toBe(confirmInput.offerDigest);
      const retryConfirm = data => page.request.post(confirmRequest.url(), {
        data, headers: { origin: host.origin, 'x-session-context': contextToken },
      });
      expect((await retryConfirm({ ...confirmInput, offerDigest: `sha256:${'0'.repeat(64)}` })).status()).toBe(409);
      expect((await retryConfirm(confirmInput)).status()).toBe(200);
      expect(count('team_revisions')).toBe(index + 1);
      expect(count('team_evidence')).toBe(index + 1);
      receipts.push(receipt);
      const stored = host.db.prepare('SELECT source_bundle FROM team_revisions WHERE revision_id=?').get(receipt.revisionId);
      expect(JSON.parse(stored.source_bundle)).toMatchObject({ programs: authored[index].programs, cases: authored[index].cases });
      const proof = host.db.prepare('SELECT cases,report FROM team_evidence WHERE id=? AND revision_id=?').get(receipt.evidenceId, receipt.revisionId);
      expect(JSON.parse(proof.cases)).toEqual(authored[index].cases);
      expect(JSON.parse(proof.report).outcomes).toEqual(examples.map(() => ({ status: 'PASS' })));
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      expect(selected()).toEqual(base);
      if (index) await nativeSave('normal', '', 201);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(selected()).toEqual({ revision_id: receipt.revisionId, generation: index + 1 });
      const activation = JSON.parse(host.db.prepare('SELECT input FROM team_activations WHERE revision_id=?').get(receipt.revisionId).input);
      expect(activation).toMatchObject({ expectedSelectionRevisionId: base.revision_id, expectedSelectionGeneration: base.generation });
      await nativeSave('high', '', 422);
      await nativeSave('high', 'Notes attached.', 201);
      await nativeSave('normal', '', index ? 422 : 201);
      await nativeSave('low', '', 201);
    }
    expect(new Set(receipts.map(receipt => receipt.evidenceId)).size).toBe(2);
    expect(repairs).toHaveLength(1);
    expect(requests).toHaveLength(3);
    expect(host.db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE call_id='initial-candidate' AND outcome='REJECTED'").get().n).toBe(1);
    const journal = host.db.prepare('SELECT payload FROM authoring_messages').all().map(({ payload }) => payload).join('\n');
    expect(journal).not.toContain('\\"type\\":\\"ProjectId\\"');
    const storageState = await page.context().storageState();
    for (const width of [390, 1440]) {
      const context = await browser.newContext({ storageState, viewport: { width, height: 900 } });
      try {
        const reopened = await context.newPage();
        const writes = [];
        reopened.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
        await reopened.goto(host.origin);
        await reopened.getByRole('button', { name: 'Customizations', exact: true }).click();
        await reopened.getByLabel('Personal or Team project').selectOption(projectId);
        await reopened.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
        const panel = reopened.getByRole('region', { name: 'Saved draft' });
        await expect(panel).toContainText('Version 2');
        await panel.getByText('Checked examples', { exact: true }).click();
        await expect(panel.getByRole('heading', { name: 'NormalBlank · PASS' })).toBeVisible();
        expect(await panel.locator('section').evaluateAll(sections => sections.map(section => section.getAttribute('aria-label')).filter(id => id !== 'TaskBeforeCreate')))
          .toEqual(examples.map(([id]) => id));
        expect(await reopened.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(writes).toEqual([]);
      } finally { await context.close(); }
    }
    expect(requests).toHaveLength(3);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('ordinary Team Studio checks and replaces an event workflow from the pinned Core packet', async ({ page }) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 844 });
  const preparation = studioPreparationPacket();
  const hooks = ['TaskCreated', 'TaskCompleted'], authored = [], receipts = [];
  let historical, dispatches = 0;
  const texts = ['Tag intake tasks after save and completion.', 'Use the revised tags for new intake tasks.'];
  const socket = createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const directory = mkdtempSync(join(process.env.TEMP ?? '.', 'keir-team-events-'));
  const copy = join(directory, 'recovery');
  let host;
  try {
    const authoring = {
      config: readAuthoringConfig({ KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra',
        KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'offline-fixture' }),
      async fetchImpl(_, { body }) {
        dispatches++;
        const request = JSON.parse(body);
        assert.equal(request.instructions, `${preparation.skillBytes}\n\n${preparation.referenceBytes}`);
        assert.deepEqual(request.tools.map(tool => tool.name), ['ask_clarification', 'prepare_candidate']);
        const { currentUserMessage, currentContext } = JSON.parse(request.input.find(item => item.role === 'user').content);
        const { snapshot, base, entries, prior } = currentContext;
        const index = texts.indexOf(currentUserMessage), version = index + 1;
        assert.equal(index, authored.length);
        assert.deepEqual(prior?.programs, authored.at(-1)?.programs ?? historical.programs);
        if (!index) assert.deepEqual(prior.historicalExamples.cases, historical.cases);
        const programs = hooks.map((entrypoint, hookIndex) => {
          const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
          const tag = `${hookIndex ? 'done' : 'saved'}-${version}`;
          return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'tag-intake',
            domain: { ...domain, fingerprint: model.digest },
            steps: [{ id: 'source', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
              { id: 'matches', let: { cel: '"intake" in source.tags' } },
              { id: 'tag', call: 'tasks.update', when: 'matches', args: { addTag: { literal: tag } } }],
            return: { record: { status: { cel: 'matches ? "UPDATED" : "NO_OP"' } } },
          }) };
        });
        const cases = [true, false].map(matches => {
          const id = matches ? 'Intake' : 'Other', tags = matches ? ['intake'] : [];
          const facts = { priority: 'normal', dueAt: '', message: '', effect: matches ? 'UPDATED' : 'NONE', createdTitle: '', linked: false, createdDetails: {} };
          return { id, initial: {}, actions: [{ id: 'Save', operation: 'tasks.save', args: { title: id, notes: '', priority: 'normal', tags, dueAt: null } },
          { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
          expected: [{ step: 'Save', facts: { ...facts, status: 'OPEN', statusCode: 201, tags: matches ? [...tags, `saved-${version}`] : tags } },
            { step: 'Complete', facts: { ...facts, status: 'COMPLETED', statusCode: 200,
              tags: matches ? [...tags, `saved-${version}`, `done-${version}`] : tags } }] };
        });
        const candidate = { snapshot, base, programs, cases, agreement: { outcomes: [currentUserMessage], exclusions: ['Other tasks are unchanged.'] } };
        authored.push(candidate);
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'function_call', name: 'prepare_candidate', call_id: `event-${version}`,
            arguments: JSON.stringify({ candidate: JSON.stringify(candidate) }) }] });
      },
    };
    const boot = (data, preparationDirectory) => start({ directory: data, port, preparationDirectory, authoring });
    host = await boot(directory, process.env.KEIR_PREPARATION_PACKET);
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    const projectId = host.team.id, proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    let headers = { origin: host.origin, 'x-session-context': contextToken };
    const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${projectId}`)}`;
    const save = async title => {
      const reply = await page.request.post(`${host.origin}/api/tasks`, {
        headers: { ...headers, 'x-task-create-id': randomUUID() }, data: { title, projectId, tags: ['intake'] },
      });
      expect(reply.status(), await reply.text()).toBe(201);
      return (await reply.json()).id;
    };
    const native = async (id, hook, revisionId) => {
      const url = `${host.origin}/api/tasks/${id}/reaction?trigger=${hook}`;
      await expect.poll(async () => (await (await page.request.get(url, { headers })).json()).state).toBe('FINISHED');
      const observed = await (await page.request.get(url, { headers })).json();
      expect(observed).toMatchObject({ revisionId, capability: 'tasks.update', receipt: { effect: 'CONFIRMED' } });
      const confirmed = await page.request.post(url.replace('/reaction?', '/reaction/reconcile?'), { headers, data: {} });
      expect((await confirmed.json()).reconciliation.receipt).toEqual(observed.receipt);
      return observed;
    };
    const noPolicy = await save('Before activation');
    const legacy = createTeamCapability(host.db, { sharedCompiler: createCompiler() });
    let original;
    try {
      const offer = { bindings: { TaskBeforeCreate: null, TaskBeforeComplete: null }, cases: { TaskBeforeCreate: null, TaskBeforeComplete: null } };
      for (const [index, hook] of hooks.entries()) {
        const { dcmBytes, pins } = index ? sharedCompletionDefinition('TEAM', '6') : sharedCreatedDefinition('TEAM', '2');
        const part = sourceUpdateOffer(projectId, { ...JSON.parse(dcmBytes), fingerprint: pins.modelDigest }, hook);
        offer.bindings[hook] = part.bindings[hook];
        offer.cases[hook] = part.cases[hook];
      }
      const authorize = () => 'maya';
      const proof = await legacy.confirmTaskBundle('maya', projectId, { expectedDraftVersion: 0, expectedSelectionGeneration: 0,
        offer, format: COMPOSED_MANIFEST }, authorize);
      expect(proof.eligible).toBe(true);
      const prior = legacy.source('maya', projectId, proof.revisionId, authorize).sourceBundle;
      historical = { cases: prior.cases, programs: Object.entries(offer.bindings).filter(([, source]) => source)
        .map(([entrypoint]) => ({ entrypoint, source: prior.sources[entrypoint], model: JSON.parse(prior.sources[entrypoint]).domain.fingerprint })) };
      const decision = { revisionId: proof.revisionId, evidenceId: proof.evidenceId, expectedDraftVersion: proof.draftVersion, cases: prior.cases };
      const { receipt } = await legacy.approve('maya', projectId, { ...decision, operationId: randomUUID() }, authorize);
      await legacy.activate('maya', projectId, { ...decision, approvalId: receipt.id, expectedSelectionGeneration: 0,
        operationId: randomUUID() }, authorize);
      original = proof.revisionId;
    } finally { await legacy.close(); }
    const oldTask = await save('Admitted under earlier workflow');
    await native(oldTask, hooks[0], original);
    await page.reload();
    await expect(page.getByRole('region', { name: 'Saved draft' })).toContainText('Version 1');
    const selected = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(projectId);
    const taskIds = [], confirmations = [];
    for (const [index, text] of texts.entries()) {
      const base = selected();
      await send(page, text);
      await expect(proposal.getByText('Expected examples · Not checked')).toBeVisible();
      const confirmation = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/confirm'));
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      const reply = await confirmation;
      expect(reply.status(), await reply.text()).toBe(200);
      const receipt = (await reply.json()).conversation.confirmation;
      confirmations.push(reply.request().postDataJSON());
      expect(receipt).toMatchObject({ status: 'CHECKED', eligible: true, draftVersion: index + 2 });
      expect(selected()).toEqual(base);
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      expect(selected()).toEqual(base);
      const duringApproval = await save('While replacement is approved');
      await native(duringApproval, hooks[0], index ? receipts[0].revisionId : original);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      expect(selected()).toEqual({ revision_id: receipt.revisionId, generation: base.generation + 1 });
      const id = await save(`Intake ${index + 1}`);
      await native(id, hooks[0], receipt.revisionId);
      taskIds.push(id); receipts.push(receipt);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    const active = selected();
    const stored = () => receipts.map(({ revisionId, evidenceId }) => ({
      revision: host.db.prepare('SELECT source_bundle,manifest,artifacts FROM team_revisions WHERE project_id=? AND revision_id=?')
        .get(projectId, revisionId),
      proof: host.db.prepare('SELECT * FROM team_evidence WHERE id=?').get(evidenceId),
    }));
    const exact = stored();
    for (const [index, { revision, proof }] of exact.entries()) {
      expect(JSON.parse(revision.source_bundle)).toMatchObject({ programs: authored[index].programs, cases: authored[index].cases });
      expect(JSON.parse(proof.report).cases.map(item => item.invocations)).toEqual(authored[index].cases.map(() => [
        { step: 'Save', entrypoint: hooks[0] }, { step: 'Complete', entrypoint: hooks[1] },
      ]));
    }
    const checkReadback = async () => {
      expect(selected()).toEqual(active);
      expect(stored()).toEqual(exact);
      for (const [index, input] of confirmations.entries()) {
        const recovered = await page.request.get(`${studio}/discussions/confirmation?${new URLSearchParams(input)}`, { headers });
        expect(recovered.status(), await recovered.text()).toBe(200);
        expect((await recovered.json()).recoveredConfirm.receipt).toEqual({ ...receipts[index], offerDigest: input.offerDigest });
      }
    };
    const capability = createTeamCapability(host.db);
    const guard = createTaskCreateGuard({ db: host.db, teamCapability: capability, commitReserveMs: 100 });
    let pending;
    try {
      // Use the native save transaction without the HTTP dispatch wake to copy an admitted event.
      const sharedCompletion = createSharedCompletion({ db: host.db, teamCapability: capability, guard });
      pending = await taskService(host.db, { sharedCompletion, guard }).createTask('maya',
        { title: 'Awaiting the native dispatcher', projectId, tags: ['intake'] }, { operationId: randomUUID() });
    } finally { await guard.close(); await capability.close(); }
    const admitted = host.db.prepare('SELECT state,event_id,original_key FROM team_admissions WHERE source_task_id=?').get(pending.id);
    expect(admitted.state).toBe('PENDING');
    mkdirSync(copy);
    await backup(host.db, join(copy, 'app.sqlite'));
    await host.close();
    host = await boot(copy, null);
    headers = await signIn(page.request, host, 'maya');
    await checkReadback();
    const settled = await native(pending.id, hooks[0], receipts[1].revisionId);
    expect(settled).toMatchObject({ eventId: admitted.event_id, originalKey: admitted.original_key });
    const disabled = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: active.generation, text: 'Change the rule.',
    } });
    expect(disabled.status(), await disabled.text()).toBe(503);
    const paused = await save('Saved while issuance is off');
    const pausedReceipt = await native(paused, hooks[0], receipts[1].revisionId);
    for (const [index, id] of taskIds.entries()) {
      const path = `${host.origin}/api/tasks/${id}`;
      for (const _ of [1, 2]) expect((await page.request.post(`${path}/complete`, { headers, data: {} })).status()).toBe(200);
      const completed = await native(id, hooks[1], receipts[index].revisionId);
      expect(completed.observation.updated.after.tags).toEqual(['intake', `saved-${index + 1}`, `done-${index + 1}`]);
    }
    expect((await page.request.post(`${host.origin}/api/tasks/${noPolicy}/complete`, { headers, data: {} })).status()).toBe(200);
    expect(host.db.prepare('SELECT policy_state FROM team_admissions WHERE source_task_id=?').get(noPolicy).policy_state).toBe('NO_POLICY');
    expect(host.db.prepare('SELECT count(*) AS n FROM shared_completion_events WHERE source_id=?').get(noPolicy).n).toBe(0);
    expect((await page.request.post(`${host.origin}/api/tasks/${oldTask}/complete`, { headers, data: {} })).status()).toBe(200);
    await native(oldTask, hooks[1], original);
    expect(host.db.prepare('SELECT count(*) AS n FROM shared_completion_events WHERE receipt IS NOT NULL').get().n).toBe(3);
    await host.close();
    host = await boot(copy, process.env.KEIR_PREPARATION_PACKET);
    headers = await signIn(page.request, host, 'maya');
    const reopened = await page.request.get(`${studio}?discussion=new`, { headers });
    expect((await reopened.json()).availability.available).toBe(true);
    await checkReadback();
    expect((await native(paused, hooks[0], receipts[1].revisionId)).receipt).toEqual(pausedReceipt.receipt);
    expect(dispatches).toBe(2);
  } finally {
    await page.close();
    try { await host?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('edition-2 Studio checks and selects a disjoint JVM mini-app', async ({ page }) => {
  test.setTimeout(75_000);
  const { KEIR_JVM_LOT_FIXTURE: directory, KEIR_JVM_RUNTIME_JAR: runtimeJar } = process.env;
  test.skip(!directory && !runtimeJar, 'Stage the Core JVM lot fixture and runtime JAR.');
  assert.ok(directory && runtimeJar);
  const preparation = studioPreparationPacket();
  const adapter = jvmLotHost({ directory, runtimeJar });
  const discover = adapter.discover;
  const isolation = adapter.isolation;
  const validatePlan = adapter.validatePlan;
  const outsideScope = ['undeclared', 'narrow-input', 'narrow-observation', 'unknown-hook'];
  let phase = 'initial', outOfScopeValidations = 0;
  adapter.validatePlan = input => {
    if (outsideScope.includes(phase)) outOfScopeValidations++;
    else validatePlan(input);
  };
  let isolationOverride;
  adapter.isolation = () => isolationOverride === undefined ? isolation() : isolationOverride;
  let withdrawn = false;
  adapter.discover = () => {
    const catalog = discover();
    return withdrawn ? { ...catalog, snapshot: 'withdrawn', entries: catalog.entries.slice(0, 1) } : catalog;
  };
  const requests = [];
  const date = '2026-06-21T12:00:00.000Z';
  const actions = [
    { id: 'IntakeA', operation: 'lots.receive', args: { lot: 'LotA', labels: ['review'], receivedAt: date } },
    { id: 'ReleaseA', operation: 'lots.release', args: { lot: 'LotA' } },
    { id: 'IntakeB', operation: 'lots.receive', args: { lot: 'LotB', labels: [], receivedAt: date } },
    { id: 'ReleaseB', operation: 'lots.release', args: { lot: 'LotB' } },
    { id: 'Missing', operation: 'lots.release', args: { lot: 'MissingLot' } },
  ];
  const expected = [
    ['LotA', 'MARKED', 'CONFIRMED', 'NOT_READ'], ['LotA', 'MARKED', 'DENIED', 'RESTRICTED'],
    ['LotB', 'RECEIVED', 'NOT_DISPATCHED', 'NOT_READ'], ['LotB', 'RELEASED', 'ALLOWED', 'CLEAR'],
    ['MissingLot', 'ABSENT', 'UNAVAILABLE', 'NOT_READ'],
  ].map(([lot, native, result, policyRead], index) => ({ step: actions[index].id, facts: { lot, native, result, policyRead } }));
  let sent;
  const host = await startAuthoringFixture({ authoringOverride: { preparation, preparationAdapter: adapter, async fetchImpl(_, { body }) {
    const request = JSON.parse(body);
    requests.push(request);
    assert.equal(request.instructions, `${preparation.skillBytes.toString('utf8')}\n\n${preparation.referenceBytes.toString('utf8')}`);
    const { currentContext: { snapshot, base, entries, isolation, prior, priorUnavailable }, transcript } = JSON.parse(request.input.at(-1).content);
    assert.deepEqual(isolation.operations.map(op => op.id), ['lots.receive', 'lots.release']);
    if (phase === 'withdrawn') {
      assert.equal(prior, null);
      assert.equal(priorUnavailable, true);
      assert.deepEqual(transcript, { messages: [], truncated: true });
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Current models checked.' }] },
      ] });
    }
    const program = (entrypoint, steps, record) => {
      const { model, domain } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
      return { model: model.digest, entrypoint, source: JSON.stringify({ language: 'keir/3', name: entrypoint.toLowerCase(),
        domain: { ...domain, fingerprint: model.digest }, entrypoint, steps, return: { record } }) };
    };
    const programs = [
      program('LotReceived', [
        { id: 'review', let: { literal: 'review', type: 'Label' } },
        { id: 'flagged', let: { cel: 'review in input.labels' } },
        { id: 'mark', when: 'flagged', call: 'lot.mark', args: { lot: { cel: 'input.lot' }, at: { cel: 'input.receivedAt' } } },
      ], { flagged: { cel: 'flagged' } }),
      program('BeforeLotRelease', [{ id: 'policy', call: 'policy.get', args: {} }],
        { decision: { cel: 'policy.restricted ? "DENY" : "ALLOW"' } }),
    ];
    sent = { snapshot, base, programs, agreement: { outcomes: ['Mark review lots on receipt and block their release.'],
      exclusions: ['Unmarked lots can still be released.'] }, cases: [{ id: 'LotSequence', initial: {}, actions, expected }] };
    if (phase === 'undeclared') sent.cases[0].actions = [{ ...actions[0], operation: 'lots.unpublished' }, ...actions.slice(1)];
    if (phase === 'missing-hook') {
      sent.cases[0].actions = [actions[0], actions[4]];
      sent.cases[0].expected = [expected[0], expected[4]];
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [
      { type: 'function_call', name: 'prepare_candidate', call_id: 'lot-proposal', arguments: JSON.stringify({ candidate: JSON.stringify(sent) }) },
    ] });
  } } });
  const team = createTeamCapability(host.db, { miniAppHost: adapter });
  try {
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    await expect(page.getByText('No rule is in use.', { exact: true })).toBeVisible();
    await send(page, 'Mark lots labelled review on receipt and block release of those lots. Leave unmarked lots alone.');
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toBeEnabled({ timeout: 15_000 });
    const state = () => team.state('maya', host.team.id, () => 'maya');
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
    const review = async () => {
      const result = await page.request.get(studio, { headers: { 'x-session-context': contextToken } });
      expect(result.status(), await result.text()).toBe(200);
      return (await result.json()).review;
    };
    const rejectDecision = async (command, token) => {
      const result = await page.request.post(`${studio}/${command}`, { data: { token },
        headers: { origin: host.origin, 'x-session-context': contextToken } });
      expect(result.status()).toBe(409);
      expect(await review()).toMatchObject({ eligible: false, token: null });
    };
    const changedIsolation = { ...isolation(), operations: isolation().operations.slice(0, 1) };
    const decisionCount = table => host.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    expect(state().draft).toBeNull();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled({ timeout: 20_000 });
    const checked = state();
    expect(checked.eligibility.eligible).toBe(true);
    expect(checked.selection.revisionId).toBeNull();
    const proof = team.evidence('maya', host.team.id, checked.evidence.id, () => 'maya');
    expect(proof.report.outcomes).toEqual([{ status: 'PASS' }]);
    expect(proof.report.cases[0].rows.map(({ facts }) => facts)).toEqual(expected.map(({ facts }) => facts));
    expect(proof.report.cases[0].invocations).toEqual([
      { step: 'IntakeA', entrypoint: 'LotReceived' }, { step: 'ReleaseA', entrypoint: 'BeforeLotRelease' },
      { step: 'IntakeB', entrypoint: 'LotReceived' }, { step: 'ReleaseB', entrypoint: 'BeforeLotRelease' },
    ]);
    expect(proof.report.cases[0].invocationDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const savedSource = team.source('maya', host.team.id, checked.draft.revisionId, () => 'maya');
    expect(savedSource.sourceBundle.programs).toEqual(sent.programs);
    const approvalToken = (await review()).token;
    expect(approvalToken).toBeTruthy();
    isolationOverride = null;
    await rejectDecision('approve', approvalToken);
    expect(decisionCount('team_approvals')).toBe(0);
    expect(team.evidence('maya', host.team.id, checked.evidence.id, () => 'maya')).toEqual(proof);
    isolationOverride = undefined;
    expect((await review()).token).toBe(approvalToken);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
    expect(state().selection.revisionId).toBeNull();
    const activationToken = (await review()).token;
    expect(activationToken).toBeTruthy();
    isolationOverride = changedIsolation;
    await rejectDecision('activate', activationToken);
    expect(decisionCount('team_activations')).toBe(0);
    isolationOverride = undefined;
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
    for (const value of [null, changedIsolation]) {
      isolationOverride = value;
      await assert.rejects(team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya'), { status: 409 });
    }
    isolationOverride = undefined;
    withdrawn = true;
    await assert.rejects(team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya'), { status: 409 });
    expect(state().eligibility.eligible).toBe(false);
    withdrawn = false;
    const observed = await team.observeSelectedMiniApp('maya', host.team.id, { initial: {}, actions }, () => 'maya');
    expect(observed.bundleDigest).toBe(checked.draft.manifest.bundleDigest);
    expect(observed.rows.map(({ facts }) => facts)).toEqual(expected.map(({ facts }) => facts));
    await page.reload();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await saved.getByText('Checked examples', { exact: true }).click();
    await expect(saved.getByRole('heading', { name: 'LotSequence · PASS' })).toBeVisible();
    expect(requests).toHaveLength(1);
    phase = 'withdrawn';
    withdrawn = true;
    await send(page, 'Read the current models again.');
    await expect(page.getByText('Current models checked.', { exact: true })).toBeVisible();
    expect(team.source('maya', host.team.id, checked.draft.revisionId, () => 'maya').sourceBundle.programs)
      .toEqual(sent.programs);
    withdrawn = false;
    const scopedChanges = [
      ['undeclared', () => {}],
      ['narrow-input', operation => { operation.input.properties.lot.const = 'OnlyThisLot'; }],
      ['narrow-observation', operation => { operation.observation.properties.result.const = 'NOT_DISPATCHED'; }],
      ['unknown-hook', operation => { operation.entrypoints = ['NotPublished']; }],
    ];
    for (const [index, [name, change]] of scopedChanges.entries()) {
      phase = name;
      isolationOverride = structuredClone(isolation());
      change(isolationOverride.operations[0]);
      await send(page, `Check the current scope: ${name}.`);
      await expect(page.getByText(/couldn’t prepare a proposal/)).toHaveCount(index + 1);
      await expect(proposal).toHaveCount(0);
    }
    expect(outOfScopeValidations).toBe(0);
    expect(decisionCount('team_revisions')).toBe(1);
    phase = 'narrow-input';
    isolationOverride = structuredClone(isolation());
    isolationOverride.operations[0].input.properties.lot.const = 'OnlyThisLot';
    await assert.rejects(team.confirmPreparedMiniApp('maya', host.team.id, {
      base: { draftVersion: checked.draftVersion, revisionId: checked.draft.revisionId,
        generation: state().selection.generation, selectionRevisionId: checked.draft.revisionId },
      source: savedSource.sourceBundle, artifacts: savedSource.artifacts, bundleDigest: checked.draft.manifest.bundleDigest,
      hostId: adapter.id, isolationDigest: digest(json(isolationOverride)),
    }, () => 'maya'), { code: 'TYPE_MISMATCH', path: '/cases/0/actions/0/args/lot' });
    expect(decisionCount('team_revisions')).toBe(1);
    expect(decisionCount('team_evidence')).toBe(1);
    expect(outOfScopeValidations).toBe(0);
    isolationOverride = undefined;
    phase = 'missing-hook';
    await send(page, 'Check a sequence that never invokes the release rule.');
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
    await expect.poll(() => state().evidence?.passed).toBe(1);
    expect(state().eligibility.eligible).toBe(false);
    const partial = team.evidence('maya', host.team.id, state().evidence.id, () => 'maya');
    expect(partial.report.outcomes).toEqual([{ status: 'PASS' }]);
    expect(partial.report.cases[0].invocations).toEqual([{ step: 'IntakeA', entrypoint: 'LotReceived' }]);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    await expect(saved.getByText('These examples do not qualify the draft for approval.')).toBeVisible();
    expect(state().selection.revisionId).toBe(checked.draft.revisionId);
  } finally { await team.close(); await page.close(); await host.close(); }
});

test('edition-2 Studio receives the real JVM catalog without a preparation lifecycle', async ({ page }) => {
  const fixture = process.env.KEIR_JVM_FIXTURE;
  test.skip(!fixture, 'Set KEIR_JVM_FIXTURE to the JVM fixture source root.');
  const preparation = studioPreparationPacket();
  const entries = ['conformance/keir-3/dcm-inventory.json', 'examples/node-host/pre-operation/dcm.json'].map(path => {
    const bytes = readFileSync(join(fixture, path));
    const { format, domain, types, entrypoints, capabilities } = JSON.parse(bytes);
    return { format, domain, types, entrypoints, capabilities,
      model: { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } };
  });
  const requests = [], scopes = [];
  let currentEntries = entries, snapshot = 'jvm-full', unsolicited = false;
  const host = await startAuthoringFixture({ authoringOverride: { preparation, preparationAdapter: {
    discover({ actor, target }) {
      scopes.push({ actor, target });
      return { snapshot, status: 'COMPLETE', entries: currentEntries };
    },
    resolveDefinition() { assert.fail('Read-only publisher must not resolve an authored model'); },
    validatePlan() { assert.fail('Read-only publisher must not validate an authored plan'); },
  }, async fetchImpl(_, { body }) {
    requests.push(JSON.parse(body));
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [unsolicited
      ? { type: 'function_call', name: 'prepare_candidate', call_id: 'unexpected-write', arguments: '{"candidate":"{}"}' }
      : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Saw ${snapshot}.` }] }] });
  } } });
  try {
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    expect(entries.flatMap(({ entrypoints }) => Object.keys(entrypoints))).toEqual(['InventoryArrived', 'BeforeOperation']);
    for (const [index, item] of [['jvm-full', entries], ['jvm-withdrawn', [entries[0]]], ['jvm-empty', []]].entries()) {
      [snapshot, currentEntries] = item;
      await send(page, `What can ${snapshot} observe?`);
      await expect(page.getByText(`Saw ${snapshot}.`, { exact: true })).toBeVisible();
      const request = requests[index];
      expect(request.instructions).toBe(`${preparation.skillBytes.toString('utf8')}\n\n${preparation.referenceBytes.toString('utf8')}`);
      expect(JSON.parse(request.input.at(-1).content).currentContext).toEqual({
        snapshot, status: 'COMPLETE', entries: currentEntries, preparation: 'UNAVAILABLE',
      });
      expect(request.tools.map(({ name }) => name)).toEqual(['ask_clarification']);
    }
    unsolicited = true;
    await send(page, 'Prepare an inventory rule.');
    await expect.poll(() => host.db.prepare('SELECT status FROM authoring_conversations').get().status).toBe('BLOCKED');
    expect(requests).toHaveLength(4);
    expect(scopes.length).toBeGreaterThanOrEqual(8);
    expect(scopes).toEqual(scopes.map(() => ({ actor: 'maya', target: `TEAM:${host.team.id}` })));
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    for (const table of ['team_revisions', 'team_evidence', 'team_approvals', 'team_activations'])
      expect(host.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(0);
  } finally { await page.close(); await host.close(); }
});

test('Studio receives the authorized Daymark model declarations for feasibility', async ({ page }) => {
  const feasibility = feasibilityPacket();
  const reply = 'The completion check can use the linked task status before the original task closes.';
  const requests = [];
  const host = await startAuthoringFixture({ authoringOverride: { feasibility, async fetchImpl(_, { body }) {
    requests.push(JSON.parse(body));
    return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }] });
  } } });
  try {
    host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    await enter(page, host, 'TEAM');
    await send(page, 'Can completing a task depend on whether its linked task is finished?');
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0].instructions).toBe(feasibility.skillBytes.toString('utf8'));
    const { currentContext } = JSON.parse(requests[0].input.at(-1).content);
    expect(Object.keys(currentContext).sort()).toEqual(['entries', 'snapshot', 'status']);
    expect(currentContext.status).toBe('PARTIAL');
    const gate = currentContext.entries.find(({ entrypoints }) => entrypoints.TaskBeforeComplete);
    expect(gate.entrypoints.TaskBeforeComplete).toMatchObject({ placement: 'BEFORE_COMMIT', effectGrant: 0 });
    expect(gate.capabilities['tasks.linkedTask']).toMatchObject({ effect: 'READ',
      parameters: { actorId: { binding: 'host' } }, result: 'LinkedTaskSummary' });
    expect(gate.types.LinkedTaskStatus.values).toEqual(['MISSING', 'OPEN', 'COMPLETED']);
    expect(gate.capabilities['tasks.create']).toBeUndefined();
    await expect(page.getByRole('button', { name: 'Confirm and check', exact: true })).toHaveCount(0);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
  } finally { await page.close(); await host.close(); }
});

test('Studio answers feasibility from changing catalogs with one pinned skill and no proposal', async ({ page }) => {
  const { skillBytes, manifest } = feasibilityPacket(), skill = skillBytes.toString('utf8');
  const question = 'Can you alert me later if the item is still unresolved?';
  const deferred = { id: 'wake', kind: 'event', description: 'Runs at the recorded time.' };
  const read = { id: 'pending', kind: 'query', description: 'Returns whether the item is unresolved at the time of the check.' };
  const alert = { id: 'alert', kind: 'effect', description: 'Sends a notice to the person.' };
  const scenarios = [
    { entries: [deferred, read, alert], output: 'Yes. At the recorded time, the system can check whether the item is unresolved and alert you only if it is.' },
    { entries: [read, alert], output: 'No timed event is available. I can explain the available checks, but cannot start the requested check later.' },
    { entries: [], output: 'This catalog has no event, status check or notification for that request.' },
    { status: 'PARTIAL', entries: [read], output: 'I can see the status check, but this partial catalog cannot tell me whether alerts are available.' },
    { status: 'UNAVAILABLE', entries: [], output: 'I cannot read the catalog now, so I cannot tell whether the request is possible.' },
    { entries: [
      { id: 'round', kind: 'event', description: 'Runs when an inspection round finishes.' },
      { id: 'verify', kind: 'query', description: 'Returns whether an inspection record is still open.' },
      { id: 'receipt', kind: 'effect', description: 'Records a notice in either the local log or the shared log.' },
    ], clarification: 'Would a notice when an inspection round ends meet your need, or must it happen at a specific time?' },
  ];
  const lateReply = 'This answer was generated for the earlier scope.';
  let index = 0, changed = false, unsolicited = false, revokeSession;
  const discovered = [], requests = [];
  const catalog = scenario => ({ snapshot: `catalog-${index}${changed ? '-changed' : ''}`,
    status: scenario.status ?? 'COMPLETE', entries: changed ? [] : scenario.entries });
  const host = await startAuthoringFixture({ authoringOverride: {
    feasibility: { skillBytes, manifest, discover({ actor, target }) {
      discovered.push({ actor, target });
      return catalog(scenarios[index] ?? scenarios[0]);
    } },
    async fetchImpl(_, { body }) {
      const request = JSON.parse(body), { output = revokeSession || index === scenarios.length ? lateReply
        : 'We can discuss feasibility, but cannot prepare a proposal here.', clarification } = scenarios[index] ?? {};
      requests.push(request);
      if (index === scenarios.length) changed = true;
      if (revokeSession) await revokeSession();
      if (index > scenarios.length && !unsolicited) {
        unsolicited = true;
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
          output: [{ type: 'function_call', call_id: 'unexpected-offer', name: 'offer_proposal', arguments: '{}' }] });
      }
      return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 },
        output: [clarification
          ? { type: 'function_call', call_id: 'scope-choice', name: 'ask_clarification', arguments: JSON.stringify({ question: clarification }) }
          : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: output }] }] });
    },
  } });
  try {
    const team = host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
    const nativeState = () => Object.fromEntries(['tasks', 'task_events', 'team_drafts', 'team_revisions', 'team_evidence',
      'team_approvals', 'team_selections', 'team_activations'].map(table => [table, host.db.prepare(`SELECT * FROM ${table}`).all()]));
    const before = nativeState();
    await enter(page, host, 'TEAM');
    for (const scenario of scenarios) {
      await send(page, question);
      await expect(page.getByText(scenario.output ?? scenario.clarification, { exact: true })).toBeVisible();
      const request = requests[index];
      expect(request.instructions).toBe(skill);
      expect(request.tools.map(tool => tool.name)).toEqual(['discover_catalog', 'ask_clarification']);
      expect(request.tools[0].description).toMatch(/complete, partial or unavailable/);
      expect(request.tools[0].description).not.toMatch(/draft/);
      const { currentContext, currentUserMessage, transcript } = JSON.parse(request.input.at(-1).content);
      expect(currentContext).toEqual(catalog(scenario));
      expect(currentUserMessage).toBe(question);
      expect(transcript.messages).toHaveLength(index * 2);
      await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Confirm and check', exact: true })).toHaveCount(0);
      index++;
    }
    expect(discovered).toHaveLength(scenarios.length * 2);
    expect(discovered.every(value => value.actor === 'maya' && value.target === `TEAM:${team.id}`)).toBe(true);
    expect(requests).toHaveLength(scenarios.length);
    expect(nativeState()).toEqual(before);
    const [discussion] = host.db.prepare('SELECT status,version,view FROM authoring_conversations').all();
    expect(discussion).toMatchObject({ status: 'AWAITING_USER', version: scenarios.length });
    expect(JSON.parse(discussion.view)).not.toHaveProperty('proposal');
    expect(host.db.prepare('SELECT count(DISTINCT run_id) AS n FROM authoring_dispatches WHERE kind=? AND outcome=?')
      .get('provider', 'SUCCESS').n).toBe(scenarios.length);
    const readDiscussion = () => host.db.prepare('SELECT status,view FROM authoring_conversations').get();
    await send(page, 'Check the current catalog once more.');
    await expect.poll(() => JSON.parse(readDiscussion().view).code).toBe('STALE_CONTEXT');
    expect(readDiscussion().status).toBe('BLOCKED');
    index++;
    changed = false;
    await send(page, 'Can you prepare something now?');
    await expect.poll(() => readDiscussion().status).toBe('IDLE');
    expect(unsolicited).toBe(true);
    expect(host.db.prepare("SELECT count(*) AS n FROM authoring_dispatches WHERE call_id='unexpected-offer' AND outcome='REJECTED'").get().n).toBe(1);
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    let logoutStatus;
    revokeSession = async () => {
      const logout = await page.request.delete(`${host.origin}/api/session`, {
        headers: { origin: host.origin, 'x-session-context': contextToken }, data: {},
      });
      logoutStatus = logout.status();
    };
    await page.getByRole('textbox', { name: 'Message to Daymark assistant' }).fill('What if my access changes?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => logoutStatus).toBe(200);
    await expect.poll(() => JSON.parse(readDiscussion().view).code).toBe('CANCELLED');
    expect(host.db.prepare("SELECT count(*) AS n FROM authoring_messages WHERE json_extract(payload,'$.text')=?")
      .get(lateReply).n).toBe(0);
    expect(nativeState()).toEqual(before);
    expect(host.db.prepare("SELECT count(*) AS n FROM authoring_messages WHERE json_type(payload,'$.offer') IS NOT NULL OR json_type(payload,'$.receipt') IS NOT NULL")
      .get().n).toBe(0);
  } finally { await page.close(); await host.close(); }
});

for (const { scope, width, code, failureText } of [
  { scope: 'PERSONAL', width: 390, code: 'PROVIDER_REPLY_BODY_INTERRUPTED', failureText: 'Daymark couldn’t read the assistant’s full reply.' },
  { scope: 'TEAM', width: 1440, code: 'PROVIDER_REPLY_FORMAT', failureText: 'Daymark couldn’t use the assistant’s answer.' },
]) test(`${scope} reads saved Studio history after an unusable provider reply`, async ({ page }) => {
  let transportCalls = 0, posts = 0;
  const privateMarker = 'synthetic-private-wire-marker';
  const headers = { 'content-type': 'application/json' };
  const earlierReply = 'Earlier saved assistant reply.';
  const host = await startAuthoringFixture({ authoringOverride: {
    async fetchImpl() {
      if (++transportCalls === 1) return Response.json({ status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: earlierReply }] }],
        usage: { input_tokens: 20, output_tokens: 10 } });
      if (scope === 'TEAM') return new Response(privateMarker, { headers });
      let started = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (started) controller.error(new Error(privateMarker));
          else { started = true; controller.enqueue(new TextEncoder().encode('{"output":')); }
        },
      }), { headers });
    },
  } });
  try {
    if (scope === 'TEAM') host.team = taskService(host.db).createProject('maya', { name: 'Fulfillment Team', mode: scope });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && /^\/api\/shared-studio\/[^/]+\/(?:turn|confirm)$/.test(path)) posts++;
    });
    await enter(page, host, scope);
    await send(page, 'Earlier discussion.');
    await expect(page.getByText(earlierReply, { exact: true })).toBeVisible();
    const held = () => host.db.prepare('SELECT reserved_micros FROM authoring_budget WHERE id=1').get().reserved_micros;
    const before = held(), text = 'Keep this message when a reply cannot be read.';
    await send(page, text);
    const read = page.getByRole('button', { name: 'Check saved work', exact: true });
    const checked = page.getByRole('status').filter({ hasText: 'Checked. This message is saved; no new proposal was received.' });
    await expect(read).toHaveAccessibleDescription('See what Daymark kept. Checking won’t send your message again.');
    await expect(page.getByText(`${failureText} Your saved work is still here. Check it before sending another message.`, { exact: true })).toBeVisible();
    await expect(checked).toHaveCount(0);
    const refreshed = page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname.startsWith('/api/shared-studio/'));
    await read.click();
    const saved = await (await refreshed).json();
    expect(saved.conversation).toMatchObject({ status: 'BLOCKED', code, offer: null });
    expect(saved.review.draftVersion).toBe(0);
    await expect(checked).toBeVisible();
    await expect(read).toHaveAccessibleDescription('Checked. This message is saved; no new proposal was received. Checking won’t send your message again.');
    await page.reload();
    await expect(read).toHaveAccessibleDescription(/won’t send your message again/);
    await expect(checked).toHaveCount(0);
    await expect(page.getByText(earlierReply, { exact: true })).toBeVisible();
    await expect(page.getByText(text, { exact: true })).toHaveCount(1);
    await expect(page.locator('body')).not.toContainText(privateMarker);
    await expect(page.getByRole('button', { name: 'Confirm and check', exact: true })).toHaveCount(0);
    const dispatches = host.db.prepare('SELECT ordinal,kind,outcome,reserved_micros,estimated_micros FROM authoring_dispatches WHERE run_id=?')
      .all(saved.conversation.runId);
    expect(dispatches).toEqual([{ ordinal: 1, kind: 'provider', outcome: 'UNKNOWN', reserved_micros: 387072, estimated_micros: null }]);
    expect(held() - before).toBe(387072);
    expect(posts).toBe(2);
    expect(transportCalls).toBe(2);
  } finally { await page.close(); await host.close(); }
});

for (const width of [1440, 390]) test(`single new-authoring route and earlier saved access at ${width}px`, async ({ page, request, browser }) => {
  const host = await fixture();
   const legacyLabel = 'Open earlier Team work';
  const memberPage = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    await page.setViewportSize({ width, height: 900 });
    const member = await signIn(request, host, 'leo');
    const oldTeam = `${host.origin}/api/projects/${host.team.id}/authoring`;
    expect((await request.get(oldTeam, { headers: member })).status()).toBe(403);
    const admin = await signIn(request, host, 'maya');
    const turn = { operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Start earlier authoring.' };
    expect((await request.post(`${host.origin}/api/authoring/turn`, { headers: admin,
      data: { ...turn, target: { kind: 'create' }, conversationId: null } })).status()).toBe(409);
    expect((await request.post(`${oldTeam}/turn`, { headers: admin, data: turn })).status()).toBe(409);
    expect((await request.post(`${host.origin}/api/projects/${host.team.id}/capability/proposals`,
      { headers: admin, data: { expectedDraftVersion: 0, reviewerId: 'leo', title: 'Legacy draft', intent: '' } })).status()).toBe(409);
    expect(host.db.prepare('SELECT count(*) n FROM authoring_conversations').get().n).toBe(0);
    expect(host.requests).toHaveLength(0);

    await page.goto(host.origin + '/#new=1');
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await expect(page.getByText('Personal · Untitled customization', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/#customization=/);
    const opened = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('customization');
    expect((await request.post(`${host.origin}/api/extensions/${opened}/compile`, { headers: admin,
      data: { hookId: 'TaskCompleted', source: '{}', draftVersion: 0 } })).status()).toBe(409);
    const legacyLink = `${host.origin}/#teamProject=${host.team.id}&studio=legacy`;
    await page.goto(legacyLink);
    await expect(page.getByText('There is no earlier draft or discussion to continue.', { exact: false })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to Customizations' }).click();
    await expect(page.getByRole('button', { name: 'New customization', exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await page.getByRole('button', { name: 'New customization', exact: true }).click();
    await expect(page.getByText('Fulfillment Team · Team admin', { exact: true })).toBeVisible();

    seedEarlierTeamDiscussion(host.db, host.team.id);
    await page.getByRole('button', { name: 'Back to Customizations' }).click();
    await expect(page.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByText('More', { exact: true }).click();
    await page.getByRole('button', { name: legacyLabel }).click();
    await expect(page.getByText('Earlier Team discussion', { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toBeVisible();
    const personal = admitTaskDraft(host.db, createLifecycle(host.db), { name: 'Earlier Personal discussion' });
    await page.goto(`${host.origin}/#customization=${personal.extensionId}`);
    await expect(page.getByRole('heading', { name: 'Earlier Personal discussion', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toBeVisible();
    await memberPage.goto(`${host.origin}/#teamProject=${host.team.id}`);
    await memberPage.getByRole('button', { name: /Continue as Leo/ }).click();
    await expect(memberPage.getByText(/Only project admins can open Studio/)).toBeVisible();
    await expect(memberPage.getByRole('button', { name: /^(New customization|Open Studio)$/ })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: legacyLabel })).toHaveCount(0);
    await memberPage.goto(legacyLink);
    await expect(memberPage.getByRole('alert')).toBeVisible();
    await expect(memberPage.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
    await expect(memberPage.getByText('Earlier Team discussion', { exact: true })).toHaveCount(0);
  } finally { await memberPage.close(); await host.app.close(); host.db.close(); }
});

test('Team member deep links stop before Shared or earlier authoring loads at either width', async ({ browser, page }, info) => {
  const host = await fixture();
  try {
    seedEarlierTeamDiscussion(host.db, host.team.id);
    await page.goto(`${host.origin}/#teamProject=${host.team.id}&studio=shared`);
    await page.getByRole('button', { name: /Continue as Maya/ }).click();
    await send(page, 'Private admin discussion');
    await expect(page.getByText('Reply to Private admin discussion', { exact: true })).toBeVisible();
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390 });
      try {
        const member = await context.newPage();
        const authors = [];
        member.on('request', request => {
          if (/\/api\/(?:shared-studio\/|projects\/[^/]+\/(?:capability|authoring)(?:\/|$))/.test(new URL(request.url()).pathname))
            authors.push(request.url());
        });
        for (const studio of ['shared', 'legacy']) {
          await member.goto(`${host.origin}/#teamProject=${host.team.id}&studio=${studio}`);
          if (studio === 'shared') await member.getByRole('button', { name: /Continue as Leo/ }).click();
          await expect(member.getByText('Fulfillment Team · Team member', { exact: true })).toBeVisible();
          await expect(member.getByRole('alert')).toHaveText('Only project admins can open Studio. You can still work on Team tasks.');
          await expect(member.getByRole('heading', { name: 'Customizations' })).toBeFocused();
          await expect(member.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(0);
          await expect(member.getByLabel('Studio conversation')).toHaveCount(0);
          await expect(member.getByRole('button', { name: /^(Read saved state|Approve this draft|Turn on|Open Studio|Open earlier Team work)$/ })).toHaveCount(0);
          await expect(member.locator('body')).not.toContainText(/Private admin discussion|Earlier Team discussion/);
          expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)).toBe(true);
          if (studio === 'shared') await member.screenshot({ path: info.outputPath(`member-${width}.png`) });
          const back = member.getByRole('button', { name: 'Back to Tasks' });
          await expect(back).toBeInViewport();
          await back.press('Enter');
          await expect(member.getByRole('heading', { name: 'Fulfillment Team' })).toBeFocused();
          await expect(member.getByRole('region', { name: 'Task list' })).toBeVisible();
        }
        expect(authors).toEqual([]);
      } finally { await context.close(); }
    }
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

test('Personal Studio grants note excerpts only for the submitted message', async ({ page }) => {
  const host = await fixture({ intake: true });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const tasks = taskService(host.db), project = host.intakeProjects[1];
    const reference = tasks.listTasks('maya', project).find(task => task.title === 'Exact reference');
    tasks.editTask('maya', reference.id, { title: reference.title, notes: 'Notes shared only on opt-in.' });
    await enter(page, host, 'PERSONAL');
    const consent = page.getByRole('checkbox', { name: 'Allow task-note excerpts for this message' });
    await expect(consent).not.toBeChecked();
    await send(page, contextRequest);
    await expect(page.getByText('No note excerpts were read.', { exact: true })).toHaveCount(1);
    await consent.check();
    await send(page, contextRequest);
    await expect(page.getByText('One permitted note excerpt was read.', { exact: true })).toBeVisible();
    await expect(consent).not.toBeChecked();
    await send(page, contextRequest);
    await expect(page.getByText('No note excerpts were read.', { exact: true })).toHaveCount(2);
    await expect(page.getByText('Personal · Untitled customization', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Saved draft' })).toHaveCount(0);
    expect(host.compilations()).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('Personal owned-project rule shows distinct project labels and reads the exact receipt after restart', async ({ page }, info) => {
  const dir = mkdtempSync(info.outputPath('owned-project-')), path = join(dir, 'app.sqlite');
  let db = openData(path), app;
  try {
    const host = await fixture({ db, intake: true, loseWrite: true });
    app = host.app;
    const [source, destination, foreign] = host.intakeProjects;
    const tasks = taskService(db);
    tasks.renameProject('maya', destination, { name: cafeNames[0] });
    await enter(page, host, 'PERSONAL');
    await send(page, ownedProjectRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(proposal.getByText(/If you later complete it, the standalone completion rule in use then can run/)).toBeVisible();
    await expect(proposal.getByText(`Create one task in “${cafeNames[0]}” (project 2)`, { exact: false })).toBeVisible();
    await expect(proposal.getByText(`No open task titled “${ownedProjectTitle}” in “${cafeNames[0]}” (project 2)`, { exact: false })).toBeVisible();
    await expect(proposal).not.toContainText(destination);
    await expect(proposal).not.toContainText(foreign);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/In the isolated example: Create.*\(project 2\)/)).toBeVisible();
    await expect(saved.getByText('In the isolated example: Create nothing.')).toBeVisible();
    await expect(saved.getByText(`Other open tasks in “${cafeNames[0]}” (project 1): “${ownedProjectTitle}”.`)).toHaveCount(2);
    await expect(saved).not.toContainText(source);
    tasks.renameProject('maya', destination, { name: 'Accounts archive' });
    await page.getByRole('button', { name: 'Read saved state', exact: true }).click();
    await expect(saved.getByText('Create one task in “Accounts archive”', { exact: false })).toBeVisible();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('owned-project.png') });
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const create = (title, tags = []) => page.request.post(`${host.origin}/api/tasks`,
      { headers: { ...headers, 'x-task-create-id': randomUUID() }, data: { projectId: source, title, tags } });
    expect((await create(ownedProjectTitle)).status()).toBe(201);
    const root = await (await create('September ledger', ['invoices'])).json(), rootPath = `/api/tasks/${root.id}`;
    expect((await page.request.post(`${host.origin}${rootPath}/complete`, { headers, data: {} })).status()).toBe(200);
    const read = async () => (await page.request.get(`${host.origin}${rootPath}/reaction`, { headers })).json();
    await expect.poll(async () => (await read()).outcome?.classification).toBe('UNCERTAIN');
    const original = await read(), child = original.receipt.value.id;
    expect(original).toMatchObject({ receipt: { effect: 'CONFIRMED' }, destinationProjectId: destination, linked: false });
    expect(await (await page.request.get(`${host.origin}/api/tasks/${child}`, { headers })).json())
      .toMatchObject({ id: child, title: ownedProjectTitle, projectId: destination });
    expect(host.writes()).toBe(1);
    const events = () => db.prepare('SELECT hook_id,item_id,revision_id,selection_generation FROM task_events WHERE source_task_id=?').all(child);
    expect(events()).toEqual([]);
    await send(page, priorityRequest);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    const selected = db.prepare(`SELECT s.revision_id,s.generation,l.extension_id FROM extension_selections s
      JOIN extension_revision_links l ON l.revision_id=s.revision_id AND l.owner_id=s.owner_id
      WHERE s.owner_id='maya' AND s.hook_id='TaskCompleted'`).get();
    expect(selected.revision_id).not.toBe(original.revisionId);
    const childPath = `/api/tasks/${child}`;
    expect((await page.request.patch(`${host.origin}${childPath}`, { headers, data: { tags: ['urgent'] } })).status()).toBe(200);
    const completeChild = () => page.request.post(`${host.origin}${childPath}/complete`, { headers, data: {} });
    expect((await completeChild()).status()).toBe(200);
    const readChild = async () => (await page.request.get(`${host.origin}${childPath}/reaction`, { headers })).json();
    await expect.poll(async () => (await readChild()).state).toBe('FINISHED');
    const childResult = await readChild();
    expect(childResult).toMatchObject({ revisionId: selected.revision_id, receipt: { effect: 'CONFIRMED', value: { id: child } },
      observation: { updated: { id: child, after: { priority: 'high' } } } });
    expect(childResult.originalKey).not.toBe(original.originalKey);
    expect((await completeChild()).status()).toBe(200);
    expect(events()).toEqual([{ hook_id: 'TaskCompleted', item_id: selected.extension_id,
      revision_id: selected.revision_id, selection_generation: selected.generation }]);
    expect(await read()).toEqual(original);
    expect(host.writes()).toBe(2);
    await app.close(); app = null; db.close(); db = null;
    db = openData(path);
    let replayed = 0;
    app = await createApp({ db, origin: host.origin, sharedCompletionWriteReply(value) { replayed++; return value; } });
    const originHeaders = { origin: host.origin, host: new URL(host.origin).host };
    const anonymous = (await app.inject({ url: '/api/session', headers: originHeaders })).json();
    const login = await app.inject({ method: 'POST', url: '/api/session', headers: { ...originHeaders, 'x-session-context': anonymous.contextToken }, payload: { userId: 'maya' } });
    expect(login.statusCode).toBe(200);
    const authorized = { ...originHeaders, 'x-session-context': login.json().contextToken,
      cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
    const repeated = await app.inject({ method: 'POST', url: `${childPath}/complete`, headers: authorized, payload: {} });
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(events()).toEqual([{ hook_id: 'TaskCompleted', item_id: selected.extension_id,
      revision_id: selected.revision_id, selection_generation: selected.generation }]);
    const observed = await app.inject({ method: 'POST', url: `${rootPath}/reaction/reconcile`, headers: authorized, payload: {} });
    expect(observed.statusCode, observed.body).toBe(200);
    expect(observed.json()).toMatchObject({ ...original, reconciliation: { receipt: original.receipt, destinationProjectId: destination } });
    const childObserved = await app.inject({ method: 'POST', url: `${childPath}/reaction/reconcile`, headers: authorized, payload: {} });
    expect(childObserved.statusCode, childObserved.body).toBe(200);
    expect(childObserved.json()).toMatchObject({ ...childResult, reconciliation: { receipt: childResult.receipt, observation: childResult.observation } });
    expect(replayed).toBe(0);
  } finally { await app?.close(); db?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [hook, stage] of [['TaskBeforeCreate', 'Before save'], ['TaskCreated', 'After save'], ['TaskCompleted', 'After completion']])
test(`Personal Studio shows the exact task evidence for ${hook}`, async ({ page }) => {
  const host = await fixture({ intake: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, exactReadRequest(hook));
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const section = proposal.getByRole('region', { name: stage });
    const reference = host.db.prepare("SELECT id FROM tasks WHERE title='Exact reference'").get().id;
    await expect(section.getByText(/Reference task 1 .*Priority is/)).toBeVisible();
    await expect(section).not.toContainText(reference);
    await section.getByText('Rule details', { exact: true }).click();
    await expect(section.getByText(reference, { exact: true })).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/Reference task 2: “Exact reference”/).first()).toBeVisible();
    await expect(saved).not.toContainText('same-title-other-task');
    await expect(saved.getByText(hook === 'TaskBeforeCreate' ? /In the isolated example: Do not save/ : /In the isolated example: Saved priority: high/)).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
  } finally { await host.app.close(); host.db.close(); }
});

for (const [hook, stage] of [['TaskCreated', 'After save'], ['TaskCompleted', 'After completion']])
test(`Personal Studio checks one ${hook} create with an exact reference and lookup`, async ({ page }) => {
  const host = await fixture({ intake: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, exactCreateRequest(hook));
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const section = proposal.getByRole('region', { name: stage });
    const [lookup, destination] = host.intakeProjects;
    await expect(section.getByText(/Reference task 1 .*Priority is/)).toBeVisible();
    await expect(section.getByRole('list', { name: 'All conditions must match' })).toContainText('“Café” (project 1)');
    await expect(section.getByText(/Create one task in/)).toContainText('“Café” (project 2)');
    await expect(section).not.toContainText(lookup);
    await expect(section).not.toContainText(destination);
    await section.getByText('Rule details', { exact: true }).click();
    await expect(section.getByText(lookup, { exact: true })).toBeVisible();
    await expect(section.getByText(destination, { exact: true })).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/Reference task 2: “Exact reference”/).first()).toBeVisible();
    await expect(saved.getByText(/In the isolated example:.*Ledger packet/)).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
  } finally { await host.app.close(); host.db.close(); }
});

test('Personal Studio preserves a negated reference tag in the proposal and saved review', async ({ page }) => {
  const host = await fixture({ intake: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, negatedTagRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    await expect(proposal.getByText(/Does not have exact tag “ready”/)).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(saved.getByText(/Does not have exact tag “ready”/)).toBeVisible();
    await saved.getByText('Checked examples').click();
    const deny = saved.getByRole('listitem').filter({ hasText: 'In the isolated example: Do not save.' });
    const allow = saved.getByRole('listitem').filter({ hasText: 'In the isolated example: Allow normal save checks to continue.' });
    const reference = page.getByText(/Reference task 1: “Exact reference”/);
    await expect(deny.locator(reference)).toContainText('no tags');
    await expect(allow.locator(reference)).toContainText('tags “ready”');
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
  } finally { await host.app.close(); host.db.close(); }
});

for (const hook of ['TaskCreated', 'TaskCompleted']) for (const exact of [false, true])
test(`Personal Studio checks an owned lookup${exact ? ' and exact reference' : ''} before one ${hook} source update`, async ({ page }) => {
  const host = await fixture({ intake: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, exact ? exactLookupUpdateRequest(hook) : ownedLookupUpdateRequest(hook));
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const section = proposal.getByRole('region', { name: hook === 'TaskCreated' ? 'After save' : 'After completion' });
    const lookupCondition = section.getByRole('list', { name: 'All conditions must match' });
    await expect(lookupCondition).toContainText(`${exact ? 'No' : 'An'} open task titled “Dispatch” in “${cafeNames[1]}” (project 2)`);
    for (const id of host.intakeProjects) await expect(section).not.toContainText(id);
    if (exact) await expect(section.getByText(/Reference task 1 .*Priority is/)).toBeVisible();
    await expect(section.getByText('The lookup checks for an open title. Only the triggering task can change.')).toBeVisible();
    await expect(section.getByText('Set priority to high.')).toBeVisible();
    await expect(section.getByText('Clear the due date.')).toBeVisible();
    await expect(section.getByText('Add tag “ready”.')).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/Other open tasks in.*\(project 1\)/).first()).toContainText(ownedUpdateTitle);
    const lookupExamples = saved.getByText(/Other open tasks in.*\(project 2\)/);
    await expect(lookupExamples.first()).toContainText(`“${exact ? ownedUpdateTitle.toLowerCase() : ownedUpdateTitle}”`);
    if (exact) await expect(lookupExamples.filter({ hasText: /“Dispatch”/ }).first()).toBeVisible();
    await expect(saved.getByText(/In the isolated example: Saved priority: high.*No due date.*Saved tags/)).toBeVisible();
    await expect(saved.getByText(/In the isolated example: Do not update/)).toHaveCount(exact ? 3 : 2);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const created of [true, false])
test(`${scope}: after-${created ? 'save' : 'completion'} source update in Studio and original HTTP receipt after restart`, async ({ page }, info) => {
  const team = scope === 'TEAM', dir = mkdtempSync(info.outputPath('source-update-')), path = join(dir, 'app.sqlite');
  const dueAt = team && !created ? sourceDueInstant : null;
  const trigger = created ? '?trigger=TaskCreated' : '';
  const source = created ? 'newly saved task' : 'completed task';
  let db = openData(path), app;
  try {
    const host = await fixture({ db, loseWrite: true });
    app = host.app;
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, created ? createdUpdateRequest : team ? completedUpdateRequest(dueAt) : groupedUpdateRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const stage = proposal.getByRole('region', { name: created ? 'After save' : 'After completion' });
    for (const text of [`Update the ${source} once.`, 'Set priority to high.', 'Add tag “ready”.',
      dueAt ? 'Set the due date to' : 'Clear the due date.'])
      await expect(stage.getByText(text)).toBeVisible();
    await expect(stage.getByText(created ? /edited or completed after saving/ : /edited after completion/)).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(new RegExp(`In the isolated example: Saved priority: high.*${dueAt ? 'Due ' : 'No due date'}.*Saved tags.*intake`))).toBeVisible();
    await expect(saved.getByText(/In the isolated example: The update leaves the task unchanged/)).toBeVisible();
    await expect(saved.getByText(`In the isolated example: Do not update the ${source}.`)).toBeVisible();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
    if (!team && !created) {
      await expect(saved.getByLabel('Grouped conditions')).toContainText(/Exact tag: “intake” or Priority: low/);
      await expect(saved.getByRole('region', { name: 'After completion' }).getByText('Clear the due date.', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Back to Customizations' }).click();
      const card = page.getByRole('article', { name: 'Untitled customization' });
      await expect(card.getByText(/Only when \(this task has the tag “intake” or this task has Low priority\).*Priority High\. Add tag “ready”\. Clear the due date\./)).toBeVisible();
      await card.getByText('Full behavior and limits', { exact: true }).click();
      await expect(card.getByText(/set its priority to High, add the tag “ready” to that task, and clear its due date, but only if/)).toBeVisible();
      await card.getByRole('button', { name: /Continue changes/ }).click();
    }
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('source-update.png') });
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const make = async (title, tags = ['intake']) => {
      const made = await page.request.post(`${host.origin}/api/tasks`, { headers: { ...headers, 'x-task-create-id': randomUUID() },
        data: { projectId, title, notes: 'Keep\0these notes', tags, priority: 'low', dueAt: '2026-12-07T07:01:02.000Z' } });
      expect(made.status(), await made.text()).toBe(201);
      return made.json();
    };
    const taskPath = task => `${host.origin}/api/tasks/${task.id}`;
    const read = async task => (await page.request.get(`${taskPath(task)}/reaction${trigger}`, { headers })).json();
    const taskState = async task => (await page.request.get(taskPath(task), { headers })).json();
    const complete = async task => {
      const reply = await page.request.post(`${taskPath(task)}/complete`, { headers, data: {} });
      expect(reply.ok(), await reply.text()).toBe(true);
      await expect.poll(async () => (await read(task)).state).toBe('FINISHED');
    };
    if (!created) {
      const sameTime = await make('Edited and restored');
      host.db.exec(`CREATE TEMP TRIGGER edit_after_completion_claim AFTER UPDATE OF state ON shared_completion_events
        WHEN NEW.state='STARTED'
        BEGIN
          UPDATE tasks SET priority='normal' WHERE id=NEW.source_id;
          UPDATE tasks SET priority='low' WHERE id=NEW.source_id;
        END`);
      await complete(sameTime);
      host.db.exec('DROP TRIGGER edit_after_completion_claim');
      expect(await read(sameTime)).toMatchObject({ receipt: null, outcome: { classification: 'BUSINESS_REJECTION' } });
      const afterEdit = await taskState(sameTime);
      expect(afterEdit).toMatchObject({ priority: sameTime.priority, dueAt: sameTime.dueAt, tags: sameTime.tags });
      expect(afterEdit.updatedAt).toBe(afterEdit.completedAt);
      const full = await make('No room for another tag', ['intake', 'a', 'b', 'c', 'd', 'e', 'f', 'g']);
      await complete(full);
      expect(await read(full)).toMatchObject({ receipt: null, outcome: { classification: 'BUSINESS_REJECTION' } });
      expect(await taskState(full)).toMatchObject({ priority: full.priority, dueAt: full.dueAt, tags: full.tags });
    }
    const root = await make('Reimburse travel'), rootPath = `/api/tasks/${root.id}`;
    if (!created) await complete(root);
    await expect.poll(async () => (await read(root)).outcome?.classification).toBe('UNCERTAIN');
    const original = await read(root);
    expect(original).toMatchObject({ capability: 'tasks.update', receipt: { kind: 'SUCCESS', effect: 'CONFIRMED', value: { id: root.id } },
      linked: false, observation: { updated: { before: { priority: 'low', dueAt: root.dueAt, tags: ['intake'] },
        after: { priority: 'high', dueAt, tags: ['intake', 'ready'] } } } });
    expect(await taskState(root)).toMatchObject({ projectId, title: root.title, notes: root.notes,
      status: created ? 'open' : 'completed', priority: 'high', dueAt, tags: ['intake', 'ready'] });
    if (team) {
      await page.goto(`${host.origin}/#teamProject=${projectId}`);
      await page.reload();
      await expect(page.getByLabel('Personal or Team project')).toHaveValue(projectId);
    } else await page.goto(host.origin);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Tasks', exact: true }).click();
    await page.getByRole('button', { name: /^Reimburse travel / }).click();
    const result = page.getByRole('region', { name: created ? 'Task creation customization outcome' : 'Customization outcome', exact: true });
    await expect(result.getByText('This task was updated.')).toBeVisible();
    await expect(result.getByRole('alert')).toHaveCount(0);
    expect(host.writes()).toBe(1);
    await app.close(); app = null; db.close(); db = null;
    db = openData(path);
    let replayed = 0;
    app = await createApp({ db, origin: host.origin, sharedCompletionWriteReply(value) { replayed++; return value; } });
    const originHeaders = { origin: host.origin, host: new URL(host.origin).host };
    const anonymous = (await app.inject({ url: '/api/session', headers: originHeaders })).json();
    const login = await app.inject({ method: 'POST', url: '/api/session', headers: { ...originHeaders, 'x-session-context': anonymous.contextToken }, payload: { userId: 'maya' } });
    expect(login.statusCode).toBe(200);
    const authorized = { ...originHeaders, 'x-session-context': login.json().contextToken,
      cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
    const reply = await app.inject({ method: 'POST', url: `${rootPath}/reaction/reconcile${trigger}`, headers: authorized, payload: {} });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json()).toMatchObject({ ...original, reconciliation: { receipt: original.receipt, observation: original.observation } });
    expect(replayed).toBe(0);
  } finally { await app?.close(); db?.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [linked, width] of [[false, 1440], [true, 1440], [true, 390]])
test(`Team shared completion gate: ${linked ? `linked task replacement at ${width}` : 'task fields only'}`, async ({ browser }, info) => {
  test.setTimeout(90_000);
  const appFactory = linked ? (await legacyLinkedModule('app')).createApp : createApp;
  const host = await fixture({ loseWrite: linked, appFactory });
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390 });
  const page = await context.newPage();
  try {
    await enter(page, host, 'TEAM');
    await send(page, linked ? linkedGateRequest : fieldGateRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const gate = panel => panel.getByRole('region', { name: 'Before completion' });
    const scope = 'The rule in use applies only to new tasks people add. Existing tasks keep the rule they started with.';
    await expect(proposal.getByText(scope)).toBeVisible();
    await expect(gate(proposal).getByText('Before completing the original task')).toBeVisible();
    await expect(proposal.getByRole('region', { name: 'After save' })).toHaveCount(linked ? 1 : 0);
    await expect(proposal.getByRole('region', { name: 'After completion' })).toHaveCount(0);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByText(scope)).toBeVisible();
    await gate(saved).getByText('Checked examples', { exact: true }).click();
    await expect(gate(saved).getByText('In the isolated example: Allow normal completion.')).toHaveCount(linked ? 2 : 1);
    await expect(gate(saved).getByText(/In the isolated example: Keep the task open/)).toHaveCount(linked ? 2 : 1);
    if (linked) for (const status of ['missing', 'open', 'completed'])
      await expect(gate(saved).getByText(`Verified linked task: ${status}.`)).toHaveCount(status === 'missing' ? 2 : 1);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('shared-team-gate.png') });
    const { contextToken } = await (await page.request.get(host.origin + '/api/session')).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const made = await page.request.post(host.origin + '/api/tasks', { headers: { ...headers, 'x-task-create-id': randomUUID() },
      data: { projectId: host.team.id, title: 'File receipt', priority: 'high', tags: ['receipt'] } });
    expect(made.status()).toBe(201);
    const root = await made.json(), url = `${host.origin}/api/tasks/${root.id}`;
    const controls = `${host.origin}/api/projects/${host.team.id}/capability`;
    const { selection } = await (await page.request.get(controls, { headers })).json();
    if (linked) {
      await send(page, replacementRequest);
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
      await expect(saved.getByRole('status')).toHaveText('Draft · Off');
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Back to Customizations', exact: true }).click();
    const active = page.getByRole('region', { name: 'What’s in use' });
    await expect(active.getByRole('heading', { name: linked ? 'Check receipt' : 'Task completion rule' })).toBeVisible();
    if (linked) await expect(active).not.toContainText(replacementSuffix.trim());
    await page.getByRole('button', { name: 'Open Studio' }).click();
    const stop = saved.getByRole('button', { name: 'Turn off for new tasks', exact: true });
    const confirmStop = saved.getByRole('button', { name: 'Confirm stop for new tasks', exact: true });
    const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
    if (linked) {
      const earlier = saved.getByRole('region', { name: 'Stop current use' });
      const more = page.getByText('More', { exact: true }).locator('..');
      const title = saved.getByRole('heading', { name: `Create “Check receipt${replacementSuffix}” · Check linked task before completion`, exact: true });
      const examples = gate(saved).getByText('Checked examples', { exact: true });
      await expect(earlier.getByRole('heading', { name: /Create “Check receipt”/ })).toBeVisible();
      await expect(earlier.getByText('Version 1 · On for new tasks')).toBeVisible();
      await expect(turnOn).toHaveCount(0);
      await expect(more).toHaveJSProperty('open', false);
      expect(await title.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect(), box = node.getBoundingClientRect();
        return text.bottom <= box.bottom + 1 && text.right <= box.right + 1 && node.scrollHeight <= node.clientHeight + 1;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath('replacement-decision.png') });
      await examples.click();
      await expect(gate(saved).getByText('Tags: “receipt”, “urgent”.', { exact: true })).toHaveCount(3);
      await expect(gate(saved).getByText('Tags: “urgent”.', { exact: true })).toBeVisible();
      await expect(gate(saved).getByText(/In the isolated example:/)).toHaveCount(4);
      const exampleRow = gate(saved).getByText('Tags: “receipt”, “urgent”.', { exact: true }).first();
      for (const readWidth of width === 390 ? [390, 1440, 390] : [1440]) {
        await page.setViewportSize({ width: readWidth, height: readWidth === 390 ? 844 : 1000 });
        // Read the same expanded example after resizing, without relying on its old scroll position.
        const conversation = page.getByLabel('Studio conversation');
        const { x, y, width: paneWidth, height } = await conversation.boundingBox();
        const decision = await title.locator('..').boundingBox();
        const row = await exampleRow.boundingBox();
        const readingTop = Math.max(y, decision.y + decision.height);
        const readingBottom = y + height;
        if (row.y < readingTop || row.y + row.height > readingBottom) {
          const readingMiddle = (readingTop + readingBottom) / 2;
          await page.mouse.move(x + paneWidth / 2, readingMiddle);
          await page.mouse.wheel(0, row.y + row.height / 2 - readingMiddle);
        }
        for (const item of [title, saved.getByText('Version 2', { exact: true }), saved.getByText('Approved · Off', { exact: true }), stop])
          await expect(item).toBeInViewport({ ratio: 0.95 });
        await expect(exampleRow).toBeInViewport();
        await expect.poll(() => stop.evaluate(node => {
          const { left, top, width, height } = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        })).toBe(true);
        expect(await saved.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`replacement-examples-${readWidth}.png`) });
      }
      const posts = [];
      await page.route('**/capability/deactivations', async route => {
        posts.push(route.request().postDataJSON());
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort();
      });
      await stop.click();
      const confirmation = saved.getByRole('group', { name: 'Confirm Team control' });
      await expect(confirmation.getByRole('heading')).toBeFocused();
      await expect(confirmation).toContainText('Version 1 · On for new tasks');
      await expect(confirmStop).toBeInViewport();
      await page.screenshot({ path: info.outputPath('replacement-stop-confirmation.png') });
      await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(stop).toBeFocused();
      expect(posts).toHaveLength(0);
      await stop.click();
      await confirmStop.click();
      const check = saved.getByRole('button', { name: 'Check saved action', exact: true });
      await expect(check).toBeInViewport();
      await expect(check).toBeFocused();
      await expect(earlier.getByText('Version 1 · Stop unconfirmed', { exact: true })).toBeVisible();
      await expect(earlier.getByText(/On for new tasks/)).toHaveCount(0);
      await expect(turnOn).toHaveCount(0);
      await expect(more).toHaveJSProperty('open', false);
      await expect(page.getByText('Advanced: emergency revocation', { exact: true })).not.toBeVisible();
      await page.screenshot({ path: info.outputPath('replacement-stop-readback.png') });
      await check.click();
      await expect(check).toHaveCount(0);
      expect(posts).toEqual([expect.objectContaining({ targetRevisionId: selection.revisionId,
        expectedSelectionRevisionId: selection.revisionId, expectedSelectionGeneration: selection.generation })]);
      await page.unroute('**/capability/deactivations');
      await expect(turnOn).toBeEnabled();
      await page.screenshot({ path: info.outputPath('replacement-ready.png') });
    } else {
      await stop.click();
      await confirmStop.click();
    }
    await expect(page.getByText('No rule is on for new tasks.')).toBeVisible();
    expect((await page.request.post(`${controls}/deactivations`, { headers, data: {
      operationId: randomUUID(), targetRevisionId: selection.revisionId, expectedSelectionRevisionId: selection.revisionId,
      expectedSelectionGeneration: selection.generation,
    } })).status()).toBe(409);
    const later = await (await page.request.post(`${host.origin}/api/tasks`, { headers: { ...headers, 'x-task-create-id': randomUUID() },
      data: { projectId: host.team.id, title: 'After stop', priority: 'high', tags: ['receipt'] } })).json();
    expect(host.db.prepare('SELECT policy_state FROM team_admissions WHERE source_task_id=?').get(later.id).policy_state).toBe('NO_POLICY');
    expect((await page.request.post(`${host.origin}/api/tasks/${later.id}/complete`, { headers, data: {} })).ok()).toBe(true);
    let child;
    const read = async () => (await page.request.get(`${url}/reaction?trigger=TaskCreated`, { headers })).json();
    if (linked) {
      await expect.poll(async () => (await read()).outcome?.classification).toBe('UNCERTAIN');
      const saved = await (await page.request.post(`${url}/reaction/reconcile?trigger=TaskCreated`, { headers, data: {} })).json();
      child = saved.receipt.value.id;
      expect(saved.reconciliation.receipt).toEqual(saved.receipt);
      expect(saved.revisionId).toBe(selection.revisionId);
      const writes = host.writes();
      await turnOn.click();
      const next = (await (await page.request.get(controls, { headers })).json()).selection;
      expect(next.revisionId).not.toBe(selection.revisionId);
      expect(await read()).toMatchObject({ revisionId: selection.revisionId, receipt: saved.receipt });
      expect(host.writes()).toBe(writes);
      const fresh = await (await page.request.post(`${host.origin}/api/tasks`, { headers: { ...headers, 'x-task-create-id': randomUUID() },
        data: { projectId: host.team.id, title: 'After replacement', priority: 'high', tags: ['receipt'] } })).json();
      const freshRead = async () => (await (await page.request.get(`${host.origin}/api/tasks/${fresh.id}/reaction?trigger=TaskCreated`, { headers })).json());
      await expect.poll(async () => (await freshRead()).receipt?.value?.id).toBeTruthy();
      const replacement = await freshRead();
      expect(replacement.revisionId).toBe(next.revisionId);
      expect(taskService(host.db).getTask('maya', replacement.receipt.value.id)).toMatchObject({
        title: `Check receipt${replacementSuffix}`, parentTaskId: fresh.id,
      });
    } else expect((await read()).state).toBe('NO_BINDING');
    await page.goto(`${host.origin}/#teamProject=${host.team.id}`);
    await page.reload();
    await expect(page.getByLabel('Personal or Team project')).toHaveValue(host.team.id);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Tasks', exact: true }).click();
    await page.getByRole('button', { name: 'File receipt', exact: true }).click();
    const detail = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Task details', exact: true }) });
    await detail.getByRole('button', { name: 'Complete task', exact: true }).click();
    await expect(detail.getByRole('region', { name: 'Last completion attempt' })).toContainText(linked
      ? 'Finish the linked check before completing this task.' : 'Add notes before completing this task.');
    if (linked) {
      await expect(detail.getByText(/“Check receipt” · Assigned to Leo · Open/)).toBeVisible();
      await expect(detail.getByRole('button', { name: 'Open task: Check receipt' })).toBeVisible();
      expect((await page.request.post(`${host.origin}/api/tasks/${child}/complete`, { headers, data: {} })).ok()).toBe(true);
    } else expect((await page.request.patch(url, { headers, data: { title: 'File receipt', notes: 'Filed.' } })).ok()).toBe(true);
    expect((await page.request.post(`${url}/complete`, { headers, data: {} })).ok()).toBe(true);
    expect((await (await page.request.get(url, { headers })).json()).status).toBe('completed');
  } finally { await context.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const [request, stages, trigger, title] of [
  [afterSaveOnly, ['After save'], 'TaskCreated', 'Check receipt'],
  [guardAndCompletion, ['Before save', 'After completion'], 'TaskCompleted', 'Archive receipt'],
]) test(`${scope}: present hooks Studio renders exactly ${stages.join(' and ')}`, async ({ page }, info) => {
  const host = await fixture();
  try {
    await page.setViewportSize({ width: scope === 'TEAM' ? 390 : 1440, height: 900 });
    await enter(page, host, scope);
    await send(page, request);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const verifyStages = async panel => {
      for (const stage of ['Before save', 'After save', 'After completion'])
        await expect(panel.getByRole('region', { name: stage, exact: true })).toHaveCount(stages.includes(stage) ? 1 : 0);
      if (scope === 'TEAM' && stages.length > 1) {
        await expect(panel.getByText(/Per-hook examples only.*No whole-sequence check/)).toBeVisible();
        await expect(panel.getByLabel('Ordered example')).toHaveCount(0);
      }
    };
    await verifyStages(proposal);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await verifyStages(saved);
    const effect = saved.getByRole('region', { name: stages.at(-1) });
    await effect.getByText('Checked examples', { exact: true }).click();
    await expect(effect.getByText(new RegExp(`In the isolated example: .*${title}`))).toBeVisible();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('present-hooks.png') });
    const { contextToken } = await (await page.request.get(host.origin + '/api/session')).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const create = notes => page.request.post(host.origin + '/api/tasks', { headers: { ...headers, 'x-task-create-id': randomUUID() },
      data: { projectId, title: 'File a receipt', tags: ['receipt'], notes } });
    if (trigger === 'TaskCompleted') expect((await create('')).status()).toBe(422);
    const reply = await create(trigger === 'TaskCreated' ? '' : 'Filed.');
    expect(reply.status(), await reply.text()).toBe(201);
    const { id } = await reply.json(), url = `${host.origin}/api/tasks/${id}`;
    const read = async hook => (await page.request.get(`${url}/reaction?trigger=${hook}`, { headers })).json();
    if (trigger === 'TaskCompleted') expect((await read('TaskCreated')).state).toBe('NO_BINDING');
    else await expect.poll(async () => (await read(trigger)).receipt?.effect).toBe('CONFIRMED');
    expect((await page.request.post(`${url}/complete`, { headers, data: {} })).ok()).toBe(true);
    await expect.poll(async () => (await read(trigger)).receipt?.effect).toBe('CONFIRMED');
    const { receipt } = await read(trigger);
    expect((await (await page.request.get(`${host.origin}/api/tasks/${receipt.value.id}`, { headers })).json()).title).toBe(title);
    expect((await read(trigger === 'TaskCreated' ? 'TaskCompleted' : 'TaskCreated')).state).toBe('NO_BINDING');
  } finally { await host.app.close(); host.db.close(); }
});

test('Personal Studio names the active item and refuses same-hook replacement until it is turned off', async ({ page }, info) => {
  const host = await fixture();
  try {
    await enter(page, host, 'PERSONAL');
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const back = page.getByRole('button', { name: 'Back to Customizations', exact: true });
    const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
    async function prepare(name) {
      await send(page, guardAndCompletion);
      await page.getByRole('region', { name: 'Current proposal' }).getByRole('button', { name: 'Confirm and check' }).click();
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByText('Approved · Off')).toBeVisible();
      const id = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('customization');
      createLifecycle(host.db).rename('maya', { extensionId: id, expectedName: 'Untitled customization', name }, () => {});
      return id;
    }
    async function open(name, id) {
      await page.getByRole('article', { name, exact: true }).locator(`#edit-${id}`).click();
      await expect(page.getByText(`Personal · ${name}`, { exact: true })).toBeVisible();
      await expect(saved.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    const a = await prepare('Receipt intake'), bName = 'Receipt archive';
    await turnOn.click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await back.click();
    await page.getByRole('button', { name: 'New customization', exact: true }).click();
    const b = await prepare(bName);
    await expect(saved.getByText(/Turn off “Receipt intake” before turning this one on/)).toBeVisible();
    await expect(turnOn).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('personal-occupied.png') });
    await back.click();
    await open('Receipt intake', a);
    await page.getByRole('button', { name: 'Turn off', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm turn off', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toHaveCount(0);
    await back.click();
    await open(bName, b);
    await turnOn.click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390]) test(`${scope}: joined lifecycle Studio and exact HTTP readback after restart at ${width}px`, async ({ page }, info) => {
  const dir = mkdtempSync(info.outputPath('bundle-')), path = join(dir, 'app.sqlite');
  let db = openData(path), app;
  try {
    const host = await fixture({ db, loseWrite: true });
    app = host.app;
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await enter(page, host, scope);
    const entry = scope === 'TEAM' ? page.getByRole('region', { name: 'New discussion' })
      : page.getByText('Describe what should happen when you save or complete a task.');
    await expect(entry).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(1);
    const first = 'What kinds of rules can this project use?';
    await send(page, first);
    await expect(page.getByText(`Reply to ${first}`, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(`Reply to ${first}`, { exact: true })).toBeVisible();
    await send(page, bundleRequest);
    const proposed = page.getByRole('region', { name: 'Current proposal' });
    for (const [stage, text] of [['Before save', 'Before saving a new task'], ['After save', 'After a new task is saved'],
      ['After completion', 'After a task is completed']]) await expect(proposed.getByRole('region', { name: stage }).getByText(text)).toBeVisible();
    const triggerText = async panel => {
      const created = panel.getByRole('region', { name: 'After save' });
      for (const text of [/newly saved task’s title/, /Copy the newly saved task’s priority/,
        /“Already checked” in the newly saved task’s project/, /90 elapsed seconds after creation/])
        await expect(created.getByText(text)).toBeVisible();
      if (scope === 'TEAM') await expect(created.getByText(/Link it to the newly saved task/)).toBeVisible();
      await expect(created).not.toContainText(/completed task|after completion/i);
      await expect(panel.getByRole('region', { name: 'After completion' }).getByText(/2 elapsed minutes after completion/)).toBeVisible();
    };
    await triggerText(proposed);
    const transcript = page.getByLabel('Studio conversation').locator('article > p');
    await expect(transcript).toHaveText([first, `Reply to ${first}`, bundleRequest,
      'Review the proposed behavior and expected examples. Confirm saves and checks it without turning it on.']);
    await proposed.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await triggerText(saved);
    for (const [stage, expected] of [['Before save', correction], ['After save', 'File the receipt check.*12:01:30.417 UTC'], ['After completion', 'Archive receipt.*12:02:00.417 UTC']]) {
      const panel = saved.getByRole('region', { name: stage });
      await panel.getByText('Checked examples', { exact: true }).click();
      await expect(panel.getByText(new RegExp(`In the isolated example: .*${expected}`))).toBeVisible();
    }
    if (scope === 'TEAM') await expect(saved.getByText(/In the isolated example:.*linked to the newly saved task/)).toBeVisible();
    await page.screenshot({ path: info.outputPath('joined-lifecycle.png') });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
     await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
     await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
     if (scope === 'PERSONAL') {
       await page.getByRole('button', { name: 'Back to Customizations' }).click();
       const card = page.getByRole('article', { name: 'Untitled customization' });
       await expect(card.getByRole('heading', { name: /What’s in use:.*Archive receipt/ })).toBeVisible();
       await expect(card.getByText(/Only the after-completion stage is shown here.*Archive receipt/)).toBeVisible();
       await expect(card.getByText('Full behavior and limits', { exact: true })).toHaveCount(0);
       await card.getByRole('button', { name: /^Open/ }).click();
       await triggerText(saved);
       await expect(saved.getByRole('region', { name: 'Before save' })).toBeVisible();
     }
     const session = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': session.contextToken };
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const make = (notes, priority = 'normal') => page.request.post(`${host.origin}/api/tasks`, {
      headers: { ...headers, 'x-task-create-id': randomUUID() },
      data: { title: 'File the receipt', projectId, tags: ['receipt'], notes, priority },
    });
    expect((await make(' ')).status()).toBe(422);
    const made = await make('Recorded.', 'high');
    expect(made.status(), await made.text()).toBe(201);
    const root = await made.json();
    const reaction = (hook, reconcile = false) => `/api/tasks/${root.id}/reaction${reconcile ? '/reconcile' : ''}?trigger=${hook}`;
    const read = async hook => (await page.request.get(host.origin + reaction(hook), { headers })).json();
    await expect.poll(async () => (await read('TaskCreated')).outcome?.classification).toBe('UNCERTAIN');
    const completed = await page.request.post(`${host.origin}/api/tasks/${root.id}/complete`, { headers, data: {} });
    expect(completed.ok()).toBe(true);
    const { completedAt } = await completed.json();
    await expect.poll(async () => (await read('TaskCompleted')).outcome?.classification).toBe('UNCERTAIN');
    const original = await Promise.all(['TaskCreated', 'TaskCompleted'].map(read));
    expect(original[0].revisionId).toBe(original[1].revisionId);
    expect(original[0].originalKey).not.toBe(original[1].originalKey);
    expect(original[0].receipt.value.id).not.toBe(original[1].receipt.value.id);
    const resultTask = async i => (await page.request.get(`${host.origin}/api/tasks/${original[i].receipt.value.id}`, { headers })).json();
    expect(await resultTask(0)).toMatchObject({ title: 'File the receipt check', priority: 'high', tags: ['receipt-check', 'handoff-ready'],
      dueAt: new Date(Date.parse(root.createdAt) + 90_000).toISOString(), ...(scope === 'TEAM' && { parentTaskId: root.id, assigneeId: 'leo' }) });
    expect(await resultTask(1)).toMatchObject({ title: 'Archive receipt', dueAt: new Date(Date.parse(completedAt) + 120_000).toISOString() });
    expect(host.writes()).toBe(2);
    if (width === 390) {
      if (scope === 'TEAM') {
         await page.getByText('More', { exact: true }).click();
         await expect(page.getByRole('region', { name: 'Saved Team history and controls' })).toBeVisible();
         await expect(page.getByText('A Shared Studio rule is on for new tasks.', { exact: false })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Turn off for new tasks', exact: true })).toBeVisible();
         await expect(page.getByRole('textbox', { name: 'Message to Daymark assistant' })).toHaveCount(1);
         await expect(page.getByRole('button', { name: 'Open earlier Team work' })).toHaveCount(0);
        await page.getByText('Advanced: emergency revocation', { exact: true }).click();
        await expect(page.getByLabel('Version to revoke')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Check examples', exact: true })).toHaveCount(0);
      } else {
        await page.getByRole('button', { name: 'Turn off', exact: true }).click();
        await page.getByRole('button', { name: 'Confirm turn off', exact: true }).click();
        await expect(saved.getByText('In use now', { exact: true })).toHaveCount(0);
        expect(host.db.prepare("SELECT revision_id FROM extension_selections WHERE owner_id='maya' ORDER BY hook_id").all().map(row => row.revision_id))
          .toEqual([null, null, null]);
      }
    }
    await app.close(); app = null; db.close(); db = null;

    db = openData(path);
    let replayed = 0;
    app = await createApp({ db, origin: host.origin, sharedCompletionWriteReply(result) { replayed++; return result; } });
    const originHeaders = { origin: host.origin, host: new URL(host.origin).host };
    const anonymous = (await app.inject({ url: '/api/session', headers: originHeaders })).json();
    const login = await app.inject({ method: 'POST', url: '/api/session', headers: { ...originHeaders, 'x-session-context': anonymous.contextToken }, payload: { userId: 'maya' } });
    expect(login.statusCode).toBe(200);
    const authorized = { ...originHeaders, 'x-session-context': login.json().contextToken,
      cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
    for (const [i, hook] of ['TaskCreated', 'TaskCompleted'].entries()) {
      const reply = await app.inject({ method: 'POST', url: reaction(hook, true), headers: authorized, payload: {} });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.json()).toMatchObject({ originalKey: original[i].originalKey, outcome: original[i].outcome,
        receipt: original[i].receipt, reconciliation: { receipt: original[i].receipt } });
    }
    expect(replayed).toBe(0);
  } finally { await app?.close(); db?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Personal business situations keep the right native outcomes through a revision and reopen', async ({ page }) => {
  test.setTimeout(120_000);
  const host = await fixture();
  let app = host.app;
  const proposal = page.getByRole('region', { name: 'Current proposal' });
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const detail = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Task details', exact: true }) });
  const tasks = taskService(host.db);
  const { id: projectId, name: projectName } = tasks.listProjects('maya').find(project => project.mode === 'PERSONAL');
  const personalProject = page.getByRole('group', { name: 'Personal projects', exact: true })
    .getByRole('button', { name: projectName, exact: true });
  const matrices = [[false, true, true, true], [false, false, false, true]];
  async function reviewAndActivate({ changedDue = false } = {}) {
    await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toBeVisible({ timeout: 20_000 });
    await proposal.getByText('Expected examples · Not checked').click();
    await expect(proposal.getByText(/No due date|Due 2026-06-02/).first()).toBeVisible();
    if (changedDue) {
      const examples = proposal.getByRole('list').filter({ hasText: /Expected:/ });
      const changed = examples.getByRole('listitem').nth(3);
      await expect(changed.getByText(/Expected:.*Prepare the relay handover.*due Jun 2, 2026, 12:00 PM UTC/)).toBeVisible();
      await expect(examples.getByRole('listitem').first().getByText('Expected: Create nothing.', { exact: true })).toBeVisible();
    }
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const approve = saved.getByRole('button', { name: 'Approve this draft' });
    await expect(approve).toBeVisible({ timeout: 20_000 });
    await approve.click();
    await saved.getByRole('button', { name: /^(Turn on|Use this version)$/ }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    const { revision_id: revision, payload } = host.db.prepare('SELECT revision_id,payload FROM extension_evidence ORDER BY rowid DESC LIMIT 1').get();
    const proof = JSON.parse(payload), bundle = savedBundle(host.db, 'PERSONAL', projectId, revision);
    expect(proof.harness).toBe(TRIGGER_DUE_CHECK);
    expect(bundleProofMatches(bundle, revision, proof)).toBe(true);
    return { revision, proof, cases: bundle.bindings.TaskCompleted.cases };
  }
  async function completeMatrix(version, evidence) {
    // The fixture writes through the native service, so reload to see each new task.
    await navigate(page, 'Tasks');
    for (const [i, creates] of matrices[version].entries()) {
      const title = `Relay shift ${version + 1}.${i + 1}`;
      const source = await tasks.createTask('maya', { projectId, title, tags: i >= 2 ? ['shift-change'] : [],
        ...(i % 2 && { dueAt: '2026-06-02T12:00:00.000Z' }) }, { operationId: randomUUID() });
      await page.reload();
      await personalProject.click({ timeout: 10_000 });
      await page.getByRole('button', { name: title, exact: true }).click({ timeout: 10_000 });
      await detail.getByRole('button', { name: 'Complete task', exact: true }).click();
      const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
      const read = async () => (await page.request.get(`${host.origin}/api/tasks/${source.id}/reaction?trigger=TaskCompleted`, {
        headers: { 'x-session-context': contextToken },
      })).json();
      await expect.poll(async () => (await read()).state).toBe('FINISHED');
      const outcome = await read();
      expect(outcome).toMatchObject({ revisionId: evidence.revision, outcome: { result: { status: creates ? 'CREATED' : 'NO_OP' } } });
      if (creates) expect(tasks.getTask('maya', outcome.receipt.value.id)).toMatchObject({ title: scenarioFollowUp, projectId, dueAt: null });
      else expect(outcome.receipt).toBeNull();
      await detail.getByRole('button', { name: 'Close task details' }).click();
    }
  }
  try {
    await enter(page, host, 'PERSONAL');
    const studioURL = page.url();
    await send(page, scenarioRequest);
    const first = await reviewAndActivate();
    expect(first.cases.map(row => !!row.expect)).toEqual(matrices[0]);
    await completeMatrix(0, first);
    await page.goto(studioURL);
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await send(page, scenarioRevision);
    await expect(page.getByText(/Example \d+ changes from create.*to create nothing.*Example \d+ still expects/)).toBeVisible({ timeout: 20_000 });
    const second = await reviewAndActivate();
    expect(second.cases.map(row => !!row.expect)).toEqual(matrices[1]);
    expect(second.cases.map(({ expect, ...row }) => row)).toEqual(first.cases.map(({ expect, ...row }) => row));
    await completeMatrix(1, second);
    await page.goto(studioURL);
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await send(page, scenarioDueRevision);
    await expect(page.getByText(/The follow-up changes in example 4\. Open Expected examples.*Example 1 still expects/)).toBeVisible({ timeout: 20_000 });
    const third = await reviewAndActivate({ changedDue: true });
    expect(third.cases).toEqual(second.cases.map(row => row.expect
      ? { ...row, expect: { ...row.expect, dueAt: '2026-06-02T12:00:00.000Z' } } : row));
    await saved.getByText('Checked examples', { exact: true }).click();
    await expect(saved.getByText(/In the isolated example:.*Prepare the relay handover.*due Jun 2, 2026, 12:00 PM UTC/)).toBeVisible();
    const replies = host.requests.length, writes = host.writes();
    expect(writes).toBe(4);
    await app.close();
    app = await host.start(host.db);
    await page.goto(studioURL);
    const signIn = page.getByRole('button', { name: /Continue as Maya/ });
    await expect(signIn.or(saved)).toBeVisible();
    if (await signIn.isVisible()) await signIn.click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    await expect(saved.getByText('Version 3', { exact: true })).toBeVisible();
    const rows = host.db.prepare('SELECT revision_id,payload FROM extension_evidence ORDER BY rowid').all();
    expect(rows.map(row => [row.revision_id, JSON.parse(row.payload)])).toEqual([first, second, third].map(({ revision, proof }) => [revision, proof]));
    expect(host.requests).toHaveLength(replies);
    expect(host.writes()).toBe(writes);
  } finally { await app.close(); host.db.close(); }
});

test('Personal before-create keeps fixed project identity across equivalent names and rename', async ({ page }, info) => {
  const host = await fixture({ intake: true });
  const plain = await createApp({ db: host.db, origin: host.origin, compiler: createCompiler() });
  const [first, second, inaccessible] = host.intakeProjects;
  try {
    const storedName = id => host.db.prepare('SELECT CAST(name AS BLOB) name FROM projects WHERE id=?').get(id).name;
    for (const [i, id] of [first, second].entries()) expect(Buffer.from(storedName(id))).toEqual(Buffer.from(cafeNames[i]));
    const authority = { host: new URL(host.origin).host, origin: host.origin };
    const session = await plain.inject({ url: '/api/session', headers: authority });
    expect(session.statusCode).toBe(200);
    const login = await plain.inject({ method: 'POST', url: '/api/session', payload: { userId: 'maya' },
      headers: { ...authority, 'x-session-context': session.json().contextToken } });
    expect(login.statusCode).toBe(200);
    const headers = { ...authority, 'x-session-context': login.json().contextToken,
      cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
    const create = (projectId, id, title) => plain.inject({ method: 'POST', url: '/api/tasks',
      payload: { projectId, title, tags: ['intake'] }, headers: { ...headers, 'x-task-create-id': id } });
    expect((await create(first, randomUUID(), 'Ordinary default save')).statusCode).toBe(201);

    await enter(page, host, 'PERSONAL');
    await send(page, exactProjectGuard);
    const checkLabels = async (panel, checked = false, names = cafeNames) => {
       const labels = names.map((name, i) => `“${name}”${names[0].normalize() === names[1].normalize() ? ` (project ${i + 1})` : ''}`);
      await expect(panel.getByText(`Project: ${labels[0]}.`, { exact: true })).toBeVisible();
      const examples = panel.locator('details').filter({ hasText: checked ? 'Checked examples' : 'Expected examples · Not checked' });
      if (await examples.getAttribute('open') === null) await examples.locator('summary').click();
      const rows = examples.getByRole('listitem');
      for (const [index, outcome] of [`Do not save. “${correction}”`, 'Allow normal save checks to continue.'].entries()) {
        const row = rows.nth(index);
        await expect(row).toContainText(`${labels[index]} · normal priority · No notes · No due date`);
        await expect(row.getByText('Tags: “intake”.')).toBeVisible();
        await expect(row.getByText(`Expected: ${outcome}`, { exact: true })).toBeVisible();
        if (checked) await expect(row.getByText(`In the isolated example: ${outcome}`, { exact: true })).toBeVisible();
      }
       for (const id of [first, second, inaccessible]) await expect(panel).not.toContainText(id);
    };
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    await checkLabels(proposal);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await checkLabels(saved, true);
    await page.screenshot({ path: info.outputPath('fixed-project-identity.png') });
    const readProof = () => host.db.prepare('SELECT id,revision_id,suite_identity,payload FROM extension_evidence').all();
    const proof = readProof();
    expect(proof).toHaveLength(1);
    const renamed = 'Cafe\u0301 Intake';
    const rename = await plain.inject({ method: 'PATCH', url: `/api/projects/${first}`, headers, payload: { name: renamed } });
    expect(rename.statusCode).toBe(200);
    expect(rename.json()).toMatchObject({ id: first, name: renamed });
    expect(Buffer.from(storedName(first))).toEqual(Buffer.from(renamed));
    await page.getByRole('button', { name: 'Read saved state', exact: true }).click();
    await checkLabels(saved, true, [renamed, cafeNames[1]]);
    expect(readProof()).toEqual(proof);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);

    const selected = host.db.prepare(`SELECT s.revision_id, l.extension_id FROM extension_selections s JOIN extension_revision_links l
      ON l.owner_id=s.owner_id AND l.revision_id=s.revision_id WHERE s.owner_id='maya' AND s.hook_id='TaskBeforeCreate'`).get();
    const exact = createLifecycle(host.db).source('maya', selected.revision_id, selected.extension_id).ruleDescription;
    expect(exact).toMatchObject({ coverage: 'complete', guard: { conditions: expect.arrayContaining([{ field: 'projectId', value: first }]) } });
    const count = () => ['tasks', 'task_events'].map(table => host.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
    const before = count();
    const operationId = randomUUID(), blocked = await create(first, operationId, 'Blocked in the chosen project');
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json()).toMatchObject({ operationId, state: 'NOT_CREATED', code: 'RULE_DENIED' });
    expect((await plain.inject({ url: `/api/task-create-operations/${operationId}`, headers })).json()).toEqual(blocked.json());
    expect(count()).toEqual(before);
    expect((await create(second, randomUUID(), 'Allowed in the other project')).statusCode).toBe(201);
  } finally { await plain.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: two priority arms qualify equally under all spellings`, async ({ page }) => {
  test.setTimeout(45_000);
  const host = await fixture(), team = scope === 'TEAM';
  const proposal = page.getByRole('region', { name: 'Current proposal' }), saved = page.getByRole('region', { name: 'Saved draft' });
  try {
    await enter(page, host, scope);
    for (const mode of ['no packed high', 'no loose high', 'wrong loose']) {
      const count = host.repairs.length;
      await send(page, `${priorityParityRequest} arms ${mode}`);
      await expect.poll(() => host.repairs.length, { timeout: 12_000 }).toBe(count + 1);
      expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'OR_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskCompleted') }]);
      await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
      await expect(proposal).toHaveCount(0);
    }
    let description;
    for (const mode of ['direct', 'explicit', 'mixed']) {
      await send(page, `${priorityParityRequest} arms ${mode}`);
      const group = proposal.getByLabel('Grouped conditions');
      await expect(group).toContainText(/Exact tag: “packed”.*Priority: low or Priority: high.*Exact tag: “loose”.*Priority: normal or Priority: high/,
        { timeout: 12_000 });
      description ??= await group.innerText();
      await expect(group).toHaveText(description);
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
      await expect(saved.getByLabel('Grouped conditions')).toHaveText(description);
      const { report } = host.db.prepare(team ? 'SELECT report FROM team_evidence ORDER BY rowid DESC LIMIT 1'
        : 'SELECT payload AS report FROM extension_evidence ORDER BY rowid DESC LIMIT 1').get();
      const checked = JSON.parse(report);
      expect(checked.harness).toBe(PRIORITY_INEQUALITY_CHECK);
      expect(checked.reports.TaskCompleted.checks.map(c => c.branch))
        .toEqual(['SKIPPED', 'SKIPPED', 'SKIPPED', 'CREATED', 'CREATED', 'CREATED', 'SKIPPED', 'CREATED']);
    }
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: after-save priority issuance keeps old proofs and reopens /7`, async ({ page }) => {
  test.setTimeout(240_000);
  // These turns compile real artifacts and then read the saved proof through Studio.
  const terminalTimeout = 45_000;
  const fallback = process.env.DAYMARK_TEST_AFTER_SAVE_PRIORITY_FALLBACK;
  const reader = fallback && (await import(pathToFileURL(join(fallback, 'src/app.mjs')).href)).createApp;
  const host = await fixture({ appFactory: reader || createApp }), team = scope === 'TEAM', hook = 'TaskCreated';
  const projectId = team ? host.team.id : taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
  let app = host.app;
  const proposal = page.getByRole('region', { name: 'Current proposal' });
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const sendRule = mode => send(page, `${afterSavePriorityRequest} ${mode}`);
  const proofs = () => host.db.prepare(team ? 'SELECT revision_id,report FROM team_evidence ORDER BY rowid'
    : 'SELECT revision_id,payload AS report FROM extension_evidence ORDER BY rowid').all();
  const pins = () => [proofs(), ...(team ? ['team_revisions', 'team_approvals', 'team_selections']
    : ['extension_revisions', 'extension_approvals', 'extension_selections'])
    .map(table => host.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())];
  async function reject(mode, code) {
    const count = host.repairs.length, before = pins();
    await sendRule(mode);
    await expect.poll(() => host.repairs.length, { timeout: terminalTimeout }).toBe(count + 1);
    const path = code === 'UNSUPPORTED_DESCRIPTION' ? `/bindings/${hook}` : hookCasesPath(scope, hook);
    expect(host.repairs.at(-1).diagnostics).toEqual([{ code, path }]);
    await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty({ timeout: terminalTimeout });
    await expect(proposal).toHaveCount(0);
    expect(pins()).toEqual(before);
  }
  async function confirm(harness) {
    const priorReports = proofs().length;
    try {
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible({ timeout: terminalTimeout });
    } catch (error) {
      const rows = proofs().slice(priorReports).flatMap(({ report }) =>
        Object.entries(JSON.parse(report).reports).flatMap(([hook, { checks }]) =>
          checks.map(({ id, classification, branch }) => ({ hook, id, classification, branch }))));
      console.error(`${scope} ${harness} Confirm: ${rows.length ? JSON.stringify(rows) : 'no new stored check rows'}`);
      throw error;
    }
    const { revision_id: revision, report: bytes } = proofs().at(-1);
    const bundle = savedBundle(host.db, scope, projectId, revision), report = JSON.parse(bytes);
    expect(bundle.manifest.harness).toBe(harness);
    expect(bundleProofMatches(bundle, revision, report)).toBe(true);
    return revision;
  }
  async function activate() {
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
  }
  async function reopen(factory) {
    await app.close();
    app = await host.start(host.db, factory);
    await page.reload();
    const signIn = page.getByRole('button', { name: /Continue as Maya/ });
    await expect(signIn.or(saved)).toBeVisible();
    if (await signIn.isVisible()) await signIn.click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
  }
  async function native(projectId, revision, rows) {
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    for (const [priority, tags, status] of rows) {
      const response = await page.request.post(`${host.origin}/api/tasks`, { headers: { ...headers, 'x-task-create-id': randomUUID() },
        data: { projectId, title: 'Native packing task', priority, tags } });
      expect(response.status()).toBe(201);
      const { id } = await response.json(), reaction = `${host.origin}/api/tasks/${id}/reaction?trigger=${hook}`;
      const result = async () => (await page.request.get(reaction, { headers })).json();
      await expect.poll(async () => (await result()).state).toBe('FINISHED');
      const outcome = await result();
      expect(outcome).toMatchObject({ revisionId: revision, outcome: { result: { status } } });
      if (status === 'CREATED') {
        expect(outcome.receipt.effect).toBe('CONFIRMED');
        const child = `${host.origin}/api/tasks/${outcome.receipt.value.id}`;
        expect(await (await page.request.get(child, { headers })).json()).toMatchObject({ title: priorityParityTitle, projectId });
        expect(await (await page.request.get(`${child}/reaction?trigger=${hook}`, { headers })).json())
          .not.toHaveProperty('eventId');
      } else expect(outcome.receipt).toBeNull();
    }
  }
  try {
    await enter(page, host, scope);
    if (reader) await reject('direct', 'UNSUPPORTED_DESCRIPTION');
    // The reader can issue the historical mixed proof without the extra after-save witness.
    await sendRule(reader ? 'arms retained mixed' : 'arms retained mixed complete');
    const retained = await confirm(PRIORITY_INEQUALITY_CHECK);
    await activate();
    const retainedPins = pins();
    if (reader) await reopen(createApp);
    expect(pins()).toEqual(retainedPins);
    await native(projectId, retained, [['high', ['packed'], 'CREATED'], ['normal', ['packed'], 'NO_OP']]);
    await saved.getByRole('button', { name: team ? 'Turn off for new tasks' : 'Turn off', exact: true }).click();
    await saved.getByRole('button', { name: team ? 'Confirm stop for new tasks' : 'Confirm turn off', exact: true }).click();
    await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    for (const mode of ['arms repeated direct', 'arms repeated explicit', 'arms wrong loose']) await reject(mode, 'OR_WITNESSES_REQUIRED');
    for (const [mode, harness] of [['explicit OR', 'daymark.shared-task-bundle-check/2'],
      ['arms explicit', AFTER_SAVE_PRIORITY_CHECK], ['arms direct', AFTER_SAVE_PRIORITY_CHECK]]) {
      await sendRule(mode);
      await expect(proposal.getByRole('region', { name: 'After save' }).getByLabel('Grouped conditions'))
        .toContainText(/Priority: low or Priority: high/, { timeout: terminalTimeout });
      await confirm(harness);
    }
    const current = proofs().at(-1).revision_id;
    await activate();
    const issued = pins();
    await reopen(reader || createApp);
    await expect(saved.getByRole('region', { name: 'After save' }).getByLabel('Grouped conditions')).toContainText(/Priority: low or Priority: high/);
    if (reader) await reject('direct', 'UNSUPPORTED_DESCRIPTION');
    expect(pins()).toEqual(issued);
    await native(projectId, current, [['high', ['packed'], 'CREATED'], ['normal', ['packed'], 'NO_OP'], ['low', ['loose'], 'NO_OP']]);
  } finally { await app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: repeated priority membership cannot bypass an omitted arm witness`, async ({ page }) => {
  const host = await fixture(), team = scope === 'TEAM';
  const proposal = page.getByRole('region', { name: 'Current proposal' });
  const saved = page.getByRole('region', { name: 'Saved draft' });
  try {
    test.setTimeout(45_000);
    await enter(page, host, scope);
    for (const mode of ['direct', 'explicit']) {
      await send(page, `${priorityParityRequest} arms repeated ${mode}`);
      await expect.poll(() => host.repairs.length, { timeout: 12_000 }).toBe(mode === 'direct' ? 1 : 2);
      expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'OR_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskCompleted') }]);
      await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
      await expect(proposal).toHaveCount(0);
    }
    await expect(saved).toHaveCount(0);
    for (const mode of ['direct', 'explicit']) {
      await send(page, `${priorityParityRequest} arms repeated ${mode} complete`);
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
      const { report } = host.db.prepare(team ? 'SELECT report FROM team_evidence ORDER BY rowid DESC LIMIT 1'
        : 'SELECT payload AS report FROM extension_evidence ORDER BY rowid DESC LIMIT 1').get();
      expect(JSON.parse(report).harness).toBe(mode === 'direct' ? PRIORITY_INEQUALITY_CHECK : 'daymark.shared-task-bundle-check/2');
    }
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: completion priority inequality matches explicit alternatives`, async ({ page }, info) => {
  const fallback = process.env.DAYMARK_TEST_PRIORITY_FALLBACK;
  test.setTimeout(fallback ? 65_000 : 45_000);
  const dir = fallback && mkdtempSync(info.outputPath('priority-rollback-'));
  const database = dir && join(dir, 'app.sqlite');
  const host = await fixture({ db: openData(database || ':memory:') }), team = scope === 'TEAM';
  let app = host.app;
  const proposal = page.getByRole('region', { name: 'Current proposal' }), saved = page.getByRole('region', { name: 'Saved draft' });
  const grouping = /Exact tag: “packed” and \( Priority: low or Priority: high \)/;
  try {
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    await enter(page, host, scope);
    await send(page, `${priorityParityRequest} missing high witness`);
    await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible({ timeout: 12_000 });
    expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'OR_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskCompleted') }]);
    await send(page, `${priorityParityRequest} wrong low only`);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByText('These examples do not qualify the draft for approval.', { exact: true })).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const proofs = () => host.db.prepare(team ? 'SELECT revision_id,report FROM team_evidence ORDER BY rowid'
      : 'SELECT revision_id,payload AS report FROM extension_evidence ORDER BY rowid').all();
    await send(page, `${priorityParityRequest} mixed`);
    await expect(proposal.getByRole('region', { name: 'Before save' }).getByLabel('Grouped conditions')).toContainText(pausedTitle);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
    const mixed = proofs().at(-1);
    const mixedBundle = savedBundle(host.db, scope, projectId, mixed.revision_id);
    expect(mixedBundle.manifest.harness).toBe(PRIORITY_INEQUALITY_CHECK);
    expect(bundleProofMatches(mixedBundle, mixed.revision_id, JSON.parse(mixed.report))).toBe(true);
    for (const mode of ['explicit OR', 'negated equality', fallback ? 'arms explicit' : 'direct']) {
      await send(page, `${priorityParityRequest} ${mode}`);
      await expect(proposal.getByLabel('Grouped conditions')).toContainText(grouping);
      if (fallback && mode === 'arms explicit') {
        // Use the exact original lease at the service seam. An HTTP server restart signs this browser out.
        const { id: discussion, run_id: runId, version: expectedVersion, state } = host.db.prepare(
          "SELECT id,run_id,version,state FROM authoring_conversations WHERE status='AWAITING_USER'").get();
        const { targetKey, sessionId } = JSON.parse(state);
        const fromFallback = name => import(pathToFileURL(join(fallback, `src/${name}.mjs`)).href);
        const [{ createAuthoringService }, { createLifecycle }, { createTeamCapability }] = await Promise.all(
          ['authoring-service', 'extension-lifecycle', 'team-capability'].map(fromFallback));
        const compiler = createCompiler(), lifecycle = createLifecycle(host.db, { compiler });
        const capability = createTeamCapability(host.db, { compiler });
        const service = createAuthoringService({ db: host.db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
          config: readAuthoringConfig({}), providerFactory() { throw new Error('Confirm must not call a provider'); } });
        try {
          const lease = { sessionId, current: () => true };
          const api = service.sharedCompletion;
          const { conversation } = api.read('maya', targetKey, lease, team ? discussion : undefined);
          const result = await api.confirm('maya', targetKey, { runId, expectedVersion, offerDigest: conversation.offer.digest }, lease, undefined,
            team ? discussion : undefined);
          expect(result.conversation.confirmation).toMatchObject({ status: 'CHECKED', eligible: true });
        } finally {
          await service.close();
          await capability.close();
        }
        await page.getByRole('button', { name: 'Read saved state', exact: true }).click();
      } else await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
      await expect(saved.getByLabel('Grouped conditions')).toContainText(grouping);
      const { revision_id: id, report: bytes } = proofs().at(-1);
      const bundle = savedBundle(host.db, scope, projectId, id), report = JSON.parse(bytes);
      expect(bundle.manifest.harness).toBe(mode === 'explicit OR' ? 'daymark.shared-task-bundle-check/2' : PRIORITY_INEQUALITY_CHECK);
      expect(report.reports.TaskCompleted.checks.map(row => row.branch)).toEqual(mode === 'arms explicit'
        ? ['SKIPPED', 'SKIPPED', 'SKIPPED', 'CREATED', 'CREATED', 'CREATED', 'SKIPPED', 'CREATED']
        : ['SKIPPED', 'SKIPPED', 'SKIPPED', 'CREATED', 'SKIPPED', 'CREATED']);
      expect(bundleProofMatches(bundle, id, report)).toBe(true);
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    }
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    if (fallback) {
      const pins = () => [proofs(), ...(team ? ['team_revisions', 'team_approvals', 'team_selections']
        : ['extension_revisions', 'extension_approvals', 'extension_selections']).map(table => host.db.prepare(`SELECT * FROM ${table}`).all())];
      const exact = pins();
      await app.close();
      host.db.close();
      host.db = openData(database);
      const { createApp: createFallbackApp } = await import(pathToFileURL(join(fallback, 'src/app.mjs')).href);
      app = await host.start(host.db, createFallbackApp);
      await page.reload();
      await page.getByRole('button', { name: /Continue as Maya/ }).click();
      if (!await saved.isVisible()) {
        await page.getByRole('button', { name: 'Customizations', exact: true }).click();
        await page.getByLabel('Personal or Team project').selectOption(projectId);
        await page.getByRole('button', { name: team ? 'Open Studio' : 'Return to Personal Studio', exact: true }).click();
      }
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByLabel('Grouped conditions')).toContainText(grouping);
      for (const [mode, code] of [['direct', 'UNSUPPORTED_DESCRIPTION'], ['arms explicit', 'OR_WITNESSES_REQUIRED']]) {
        const count = host.repairs.length;
        await send(page, `${priorityParityRequest} ${mode}`);
        await expect.poll(() => host.repairs.length).toBe(count + 1);
        expect(host.repairs.at(-1).diagnostics[0].code).toBe(code);
        await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
        await expect(proposal).toHaveCount(0);
      }
      await send(page, `${priorityParityRequest} arms repeated explicit`);
      await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toBeEnabled();
      expect(pins()).toEqual(exact);
    }
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const api = (route, data) => page.request.fetch(`${host.origin}/api/${route}`, { method: data ? 'POST' : 'GET', data,
      headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': randomUUID() } });
    const nativeCases = [['low', ['packed'], true], ['high', ['packed'], true], ['normal', ['packed'], false], ['low', ['packed-copy'], false]];
    if (fallback) nativeCases.push(['low', ['loose'], false], ['normal', ['loose'], true], ['high', ['loose'], true]);
    for (const [priority, tags, creates] of nativeCases) {
      const created = await api('tasks', { projectId, title: 'Native packing task', priority, tags });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      expect((await api(`tasks/${id}/complete`, {})).ok()).toBe(true);
      const reaction = `tasks/${id}/reaction`;
      await expect.poll(async () => (await (await api(reaction)).json()).state).toBe('FINISHED');
      const result = await (await api(reaction)).json();
      if (creates) {
        expect(result.receipt).toMatchObject({ effect: 'CONFIRMED' });
        expect(await (await api(`tasks/${result.receipt.value.id}`)).json()).toMatchObject({ title: priorityParityTitle, projectId });
      } else expect(result).toMatchObject({ receipt: null, outcome: { result: { status: 'NO_OP' } } });
    }
    expect(host.writes()).toBe(fallback ? 4 : 2);
  } finally {
    await page.close();
    await app.close();
    host.db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390])
test(`${scope} ${width}: grouped before-save lookup checks exact observed facts`, async ({ page }, info) => {
  const fallback = process.env.DAYMARK_TEST_GROUPED_LOOKUP_FALLBACK;
  const directory = fallback && mkdtempSync(info.outputPath('lookup-rollback-'));
  const database = directory && join(directory, 'app.sqlite');
  const host = await fixture({ db: openData(database || ':memory:') }), team = scope === 'TEAM';
  let app = host.app;
  const saved = page.getByRole('region', { name: 'Saved draft' }), proposal = page.getByRole('region', { name: 'Current proposal' });
  try {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await enter(page, host, scope);
    await send(page, pairedFieldsRequest);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off')).toBeVisible();
    const approvals = () => host.db.prepare(team ? 'SELECT * FROM team_approvals' : 'SELECT * FROM extension_approvals').all();
    const previous = approvals()[0];
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    expect(savedBundle(host.db, scope, projectId, previous.revision_id).manifest.harness).toBe(CATALOG_CHECK);

    await send(page, `${pausedRequest} wrong AND`);
    await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
    expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'BEFORE_SAVE_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskBeforeCreate') }]);
    await expect(proposal).toHaveCount(0);
    await send(page, pausedRequest);
    const grouping = /Priority: high or An open task has the exact title “Receiving paused” in this project/;
    await expect(proposal.getByLabel('Grouped conditions')).toContainText(grouping);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByLabel('Grouped conditions')).toContainText(grouping);
    await saved.getByText('Checked examples').click();
    const rows = saved.getByRole('listitem');
    for (const [i, allowed] of [true, false, false, false].entries()) {
      const result = allowed ? 'Allow normal save checks to continue.' : `Do not save. “${pausedCorrection}”`;
      await expect(rows.nth(i)).toContainText(`In the isolated example: ${result}`);
    }
    const { revision_id: id, report: bytes } = host.db.prepare(team
      ? 'SELECT revision_id,report FROM team_evidence ORDER BY rowid DESC LIMIT 1'
      : 'SELECT revision_id,payload AS report FROM extension_evidence ORDER BY rowid DESC LIMIT 1').get();
    const bundle = savedBundle(host.db, scope, projectId, id), report = JSON.parse(bytes);
    expect(bundle.manifest.harness).toBe(GROUPED_GUARD_LOOKUP_CHECK);
    expect(bundleProofMatches(bundle, id, report)).toBe(true);
    const observed = report.reports.TaskBeforeCreate.checks;
    expect(observed.map(row => row.openMatches)).toEqual([false, false, true, true].map(matches => [{ title: pausedTitle, matches }]));
    for (const openMatches of [[], [{ title: pausedTitle, matches: true }], [{ title: pausedTitle.toLowerCase(), matches: true }],
      [{ title: pausedTitle, matches: false }, { title: pausedTitle, matches: false }]]) {
      const invalid = structuredClone(report);
      invalid.reports.TaskBeforeCreate.checks[1].openMatches = openMatches;
      expect(bundleProofMatches(bundle, id, invalid)).toBe(false);
    }
    expect(completionProofMatches(bundle.bindings.TaskBeforeCreate, id, report.reports.TaskBeforeCreate,
      bundleDescriptionOptions({ format: COMPOSED_MANIFEST, harness: CATALOG_CHECK }))).toBe(false);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    expect(approvals()).toContainEqual(previous);
    if (fallback) {
      const pins = () => (team ? ['team_revisions', 'team_evidence', 'team_approvals', 'team_selections']
        : ['extension_revisions', 'extension_evidence', 'extension_approvals', 'extension_selections'])
        .map(table => host.db.prepare(`SELECT * FROM ${table}`).all());
      const exact = pins();
      await app.close();
      host.db.close();
      host.db = openData(database);
      const { createApp: createFallbackApp } = await import(pathToFileURL(join(fallback, 'src/app.mjs')).href);
      app = await host.start(host.db, createFallbackApp);
      await page.reload();
      await page.getByRole('button', { name: /Continue as Maya/ }).click();
      if (!await saved.isVisible()) {
        await page.getByRole('button', { name: 'Customizations', exact: true }).click();
        await page.getByLabel('Personal or Team project').selectOption(projectId);
        await page.getByRole('button', { name: team ? 'Open Studio' : 'Return to Personal Studio', exact: true }).click();
      }
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByLabel('Grouped conditions')).toContainText(grouping);
      expect(pins()).toEqual(exact);
      await send(page, pausedRequest);
      await expect.poll(() => host.repairs.at(-1).diagnostics[0].code).toBe('UNSUPPORTED_DESCRIPTION');
      await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
      await expect(proposal).toHaveCount(0);
      expect(pins()).toEqual(exact);
      await send(page, pairedFieldsRequest);
      await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toBeEnabled();
      expect(pins()).toEqual(exact);
    }
    if (!team) {
      await page.getByRole('button', { name: 'Back to Customizations' }).click();
      await expect(page.getByRole('article', { name: 'Untitled customization' }).getByText(
        /^Saving is stopped only when .*an open task in this task’s project has the exact title “Receiving paused”/)).toBeVisible();
    }

    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const post = (path, data) => page.request.post(`${host.origin}/api/${path}`, {
      headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': randomUUID() }, data,
    });
    const create = (title, priority = 'normal') => post('tasks', { projectId, title, priority });
    const other = taskService(host.db).createProject('maya', { name: 'Other receiving area', mode: scope });
    expect((await post('tasks', { projectId: other.id, title: pausedTitle })).status()).toBe(201);
    expect((await create(pausedTitle.toLowerCase())).status()).toBe(201);
    expect((await create('Allowed with other-project and case-only matches')).status()).toBe(201);
    const marker = await (await create(pausedTitle)).json();
    expect(marker.title).toBe(pausedTitle);
    const checkDenied = async priority => {
      const refused = await create('Do not create this candidate', priority);
      expect(refused.status()).toBe(422);
      expect(await refused.json()).toMatchObject({ state: 'NOT_CREATED', code: 'RULE_DENIED', message: pausedCorrection });
    };
    await checkDenied('normal');
    expect((await post(`tasks/${marker.id}/complete`, {})).ok()).toBe(true);
    expect((await create('Allowed with only a closed exact title')).status()).toBe(201);
    await checkDenied('high');
    const prepare = host.db.prepare;
    try {
      host.db.prepare = function (sql) {
        if (sql.includes('title COLLATE BINARY=?')) throw new Error('Synthetic open-task read failure');
        return prepare.call(this, sql);
      };
      const blocked = await create('Do not create this candidate', 'high');
      expect(blocked.status()).toBe(503);
      expect(await blocked.json()).toMatchObject({ state: 'NOT_CREATED', code: 'CHECK_UNAVAILABLE' });
    } finally { host.db.prepare = prepare; }
    expect(host.db.prepare("SELECT count(*) n FROM tasks WHERE title='Do not create this candidate'").get().n).toBe(0);
    expect(host.writes()).toBe(0);
  } finally {
    await page.close();
    await app.close();
    host.db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: catalog opposite Boolean predicates share a witness fact`, async ({ page }, info) => {
  const fallback = process.env.DAYMARK_TEST_CATALOG_FALLBACK;
  const directory = fallback && mkdtempSync(info.outputPath('boolean-rollback-'));
  const path = directory && join(directory, 'app.sqlite');
  let db = openData(path || ':memory:');
  const host = await fixture({ db }), team = scope === 'TEAM';
  let app = host.app;
  try {
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    await enter(page, host, scope);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    for (const mode of ['missing due-date witness', 'wrong decision']) {
      await send(page, `${pairedFieldsRequest} ${mode}`);
      await expect.poll(() => host.repairs.length).toBe(mode === 'wrong decision' ? 2 : 1);
      expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'BEFORE_SAVE_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskBeforeCreate') }]);
      await expect(proposal).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
      await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
    }
    await send(page, pairedFieldsRequest);
    const grouped = /Has notes and Has no due date.*or.*Has no notes and Has a due date/;
    await expect(proposal.getByLabel('Grouped conditions')).toContainText(grouped);
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(saved.getByLabel('Grouped conditions')).toContainText(grouped);
    await saved.getByText('Checked examples').click();
    const rows = saved.getByRole('listitem');
    for (const [i, allowed] of [true, false, false, true].entries()) {
      const result = allowed ? 'Allow normal save checks to continue.' : `Do not save. “${pairedFieldsCorrection}”`;
      await expect(rows.nth(i)).toContainText(`In the isolated example: ${result}`);
    }
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    if (fallback) {
      const tables = team ? ['team_evidence', 'team_approvals', 'team_selections']
        : ['extension_evidence', 'extension_approvals', 'extension_selections'];
      const pins = () => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
      const before = pins();
      await app.close();
      db.close();
      db = openData(path);
      const { createApp: createFallbackApp } = await import(pathToFileURL(join(fallback, 'src/app.mjs')).href);
      app = await host.start(db, createFallbackApp);
      await page.reload();
      await page.getByRole('button', { name: /Continue as Maya/ }).click();
      if (!await saved.isVisible()) {
        await page.getByRole('button', { name: 'Customizations', exact: true }).click();
        await page.getByLabel('Personal or Team project').selectOption(projectId);
        await page.getByRole('button', { name: team ? 'Open Studio' : 'Return to Personal Studio', exact: true }).click();
      }
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByLabel('Grouped conditions')).toContainText(grouped);
      expect(pins()).toEqual(before);
    }
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const inputs = [{}, { notes: 'Intake details' }, { dueAt: sourceDueInstant }, { notes: 'Intake details', dueAt: sourceDueInstant }];
    for (const [i, fields] of inputs.entries()) {
      const response = await page.request.post(`${host.origin}/api/tasks`, {
        headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': randomUUID() },
        data: { projectId, title: `Paired fields ${i}`, ...fields },
      });
      expect(response.status()).toBe(i === 0 || i === 3 ? 201 : 422);
      if (i === 1 || i === 2) expect(await response.json()).toMatchObject({ code: 'RULE_DENIED', message: pairedFieldsCorrection });
    }
    await navigate(page, 'Tasks');
    await page.getByRole('textbox', { name: 'New task title' }).fill('Intake from Tasks');
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New task', exact: true });
    const notes = dialog.getByLabel('Notes (optional)', { exact: true });
    const add = dialog.getByRole('button', { name: 'Add task', exact: true });
    await notes.fill('Intake details');
    await add.click();
    await expect(dialog.getByRole('alert')).toHaveText(`Not added. ${pairedFieldsCorrection}`);
    await expect(notes).toHaveValue('Intake details');
    await notes.clear();
    await add.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Intake from Tasks', { exact: true })).toBeVisible();
    expect(host.writes()).toBe(0);
  } finally {
    await page.close();
    await app.close();
    db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: catalog grouped save and negated membership in Studio and native Tasks`, async ({ page }, info) => {
  const fallback = process.env.DAYMARK_TEST_CATALOG_FALLBACK;
  const directory = fallback && mkdtempSync(info.outputPath('catalog-rollback-'));
  const path = directory && join(directory, 'app.sqlite');
  let db = openData(path || ':memory:');
  const host = await fixture({ db }), team = scope === 'TEAM';
  let app = host.app;
  try {
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    await enter(page, host, scope);
    await send(page, catalogRequest);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const grouped = /Do not save when \( \( Priority: high and Has no notes \) or Has exact tag “blocked” \).*Add notes or remove the blocked tag/;
    const negated = 'Does not have exact tag “archived”';
    for (const panel of [proposal, saved]) {
      await expect(panel.getByText(grouped)).toBeVisible();
      await expect(panel.getByText(negated, { exact: true })).toBeVisible();
      if (panel === proposal) await panel.getByRole('button', { name: 'Confirm and check' }).click();
    }
    const beforeSave = saved.getByRole('region', { name: 'Before save' }), afterCompletion = saved.getByRole('region', { name: 'After completion' });
    await beforeSave.getByText('Checked examples').click();
    await expect(beforeSave.getByText(`In the isolated example: Do not save. “${catalogCorrection}”`)).toHaveCount(2);
    await expect(beforeSave.getByText('In the isolated example: Allow normal save checks to continue.')).toHaveCount(2);
    await afterCompletion.getByText('Checked examples').click();
    await expect(afterCompletion.getByText(/In the isolated example: Create “Check the completed task”/)).toBeVisible();
    await expect(afterCompletion.getByText('In the isolated example: Create nothing.')).toBeVisible();
    for (const [name, text] of [['grouped', grouped], ['negated', negated]]) {
      await saved.getByText(text).scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`catalog-${name}.png`) });
    }

    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const { revision_id: revision, report: reportBytes } = host.db.prepare(team
      ? 'SELECT revision_id,report FROM team_evidence' : 'SELECT revision_id,payload AS report FROM extension_evidence').get();
    const report = JSON.parse(reportBytes);
    const bundle = savedBundle(host.db, scope, projectId, revision);
    expect(bundle.manifest).toMatchObject({ format: COMPOSED_MANIFEST, harness: CATALOG_CHECK });
    expect(bundleProofMatches(bundle, revision, report)).toBe(true);
    expect(bundleProofMatches(bundle, 'a-different-revision', report)).toBe(false);
    const previous = { format: COMPOSED_MANIFEST, harness: 'daymark.shared-task-bundle-check/2' };
    expect(bundleProofMatches(bundle, revision, { ...report, harness: previous.harness })).toBe(false);
    for (const [hook, binding] of Object.entries(bundle.bindings)) {
      expect(completionProofMatches(binding, revision, report.reports[hook], bundleDescriptionOptions(previous))).toBe(false);
    }

    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    if (fallback) {
      const exactRows = () => (team ? ['team_revisions', 'team_evidence', 'team_approvals', 'team_selections']
        : ['extension_revisions', 'extension_evidence', 'extension_approvals', 'extension_selections']).map(table =>
        db.prepare(`SELECT * FROM ${table}`).all());
      const pins = exactRows();
      await app.close();
      db.close();
      db = openData(path);
      const { createApp: createFallbackApp } = await import(pathToFileURL(join(fallback, 'src/app.mjs')).href);
      app = await host.start(db, createFallbackApp);
      await page.reload();
      await page.getByRole('button', { name: /Continue as Maya/ }).click();
      if (!await saved.isVisible()) {
        await page.getByRole('button', { name: 'Customizations', exact: true }).click();
        await page.getByLabel('Personal or Team project').selectOption(projectId);
        await page.getByRole('button', { name: team ? 'Open Studio' : 'Return to Personal Studio', exact: true }).click();
      }
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
      await expect(saved.getByText(grouped)).toBeVisible();
      await expect(saved.getByText(negated, { exact: true })).toBeVisible();
      expect(exactRows()).toEqual(pins);
      expect(host.requests).toHaveLength(1);
    }
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const api = (route, data, operation = randomUUID()) => page.request.fetch(`${host.origin}/api/${route}`, { method: data ? 'POST' : 'GET', data,
      headers: { origin: host.origin, 'x-session-context': contextToken, 'x-task-create-id': operation } });
    for (const fields of [{ priority: 'high', notes: ' ' }, { priority: 'low', tags: ['blocked'], notes: 'Already has notes' }]) {
      const operation = randomUUID();
      const refused = await api('tasks', { projectId, title: 'Denied candidate', ...fields }, operation);
      expect(refused.status()).toBe(422);
      expect(await refused.json()).toMatchObject({ state: 'NOT_CREATED', code: 'RULE_DENIED', message: catalogCorrection });
      expect(await (await api(`task-create-operations/${operation}`)).json()).toEqual(await refused.json());
    }
    expect(db.prepare("SELECT count(*) n FROM tasks WHERE title='Denied candidate'").get().n).toBe(0);
    for (const archived of [false, true]) {
      const created = await api('tasks', { projectId, title: 'Allowed candidate', priority: 'high', notes: 'Has notes',
        tags: ['blocked-copy', 'archived-copy', ...(archived ? ['archived'] : [])] });
      expect(created.status()).toBe(201);
      const task = await created.json(), reaction = `tasks/${task.id}/reaction`;
      expect((await api(`tasks/${task.id}/complete`, {})).ok()).toBe(true);
      await expect.poll(async () => (await (await api(reaction)).json()).state).toBe('FINISHED');
      const result = await (await api(reaction)).json();
      if (archived) expect(result).toMatchObject({ receipt: null, outcome: { result: { status: 'NO_OP' } } });
      else {
        expect(result.receipt).toMatchObject({ effect: 'CONFIRMED' });
        expect(await (await api(`tasks/${result.receipt.value.id}`)).json()).toMatchObject({ title: catalogTaskTitle, projectId });
      }
    }
    expect(host.writes()).toBe(1);
    if (fallback) {
      await send(page, catalogRequest);
      await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
      expect(host.repairs.at(-1).diagnostics).toEqual([{ code: 'UNSUPPORTED_DESCRIPTION', path: '/bindings/TaskBeforeCreate' }]);
      await expect(proposal).toHaveCount(0);
      await send(page, guardRequest);
      await expect(proposal.getByRole('button', { name: 'Confirm and check' })).toBeEnabled();
      await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    }
  } finally {
    await page.close();
    await app.close();
    db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

for (const [scope, mode, code] of [
  ['PERSONAL', 'missing guard witness', 'BEFORE_SAVE_WITNESSES_REQUIRED'],
  ['TEAM', 'missing tag witness', 'NEGATED_TAG_WITNESSES_REQUIRED'],
  ['TEAM', 'wrong denial'],
  ['PERSONAL', 'wrong follow-up'],
]) test(`${scope}: catalog rejects ${mode}`, async ({ page }) => {
  const host = await fixture();
  try {
    await enter(page, host, scope);
    await send(page, `${catalogRequest} ${mode}`);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    if (code) {
      await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
      const hook = mode.includes('guard') ? 'TaskBeforeCreate' : 'TaskCompleted';
      expect(host.repairs.map(repair => repair.diagnostics)).toEqual([[{ code, path: hookCasesPath(scope, hook) }]]);
      await expect(proposal).toHaveCount(0);
      await expect(saved).toHaveCount(0);
    } else {
      await proposal.getByRole('button', { name: 'Confirm and check' }).click();
      await expect(saved.getByText('These examples do not qualify the draft for approval.', { exact: true })).toBeVisible();
      await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
      const report = host.db.prepare(mode === 'wrong denial' ? 'SELECT passed FROM team_evidence' : 'SELECT passed FROM extension_evidence').get();
      expect(report.passed).toBe(0);
    }
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: before-create decision in Studio and native Tasks`, async ({ page }, info) => {
  const host = await fixture();
  const team = scope === 'TEAM';
  try {
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, guardRequest);
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card.getByText('Before saving a new task')).toBeVisible();
    if (team) await expect(card.getByText(/does not check tasks generated by earlier pinned rules/)).toBeVisible();
    await expect(card.getByText(`If all conditions match, do not save. Show “${correction}”.`)).toBeVisible();
    await card.getByText('Expected examples · Not checked').click();
    await expect(card.getByText(`Expected: Do not save. “${correction}”`)).toBeVisible();
    await expect(card.getByText('Expected: Allow normal save checks to continue.')).toBeVisible();
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(`In the isolated example: Do not save. “${correction}”`)).toBeVisible();
    await expect(saved.getByText('In the isolated example: Allow normal save checks to continue.')).toBeVisible();
    await page.screenshot({ path: info.outputPath('before-create-proof.png') });
    const session = await (await page.request.get(host.origin + '/api/session')).json();
    const projectId = team ? host.team.id : host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    const api = (path, method, data, operation = randomUUID()) => page.request.fetch(host.origin + '/api/' + path, { method, data,
      headers: { origin: host.origin, 'x-session-context': session.contextToken, 'x-task-create-id': operation } });
    const fields = { projectId, title: 'Keep my draft', tags: [' Intake '], notes: ' ' };
    expect((await api('tasks', 'POST', { ...fields, title: 'Before approval' })).ok()).toBe(true);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    expect((await api('tasks', 'POST', { ...fields, title: 'Before turn on' })).ok()).toBe(true);
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    const op = randomUUID(), refused = await api('tasks', 'POST', fields, op);
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toMatchObject({ code: 'RULE_DENIED', message: correction });
    expect(await (await api(`task-create-operations/${op}`, 'GET')).json()).toMatchObject({ state: 'NOT_CREATED', code: 'RULE_DENIED' });
    await navigate(page, 'Tasks');
    const input = page.getByRole('textbox', { name: 'New task title' });
    await input.fill(fields.title);
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New task', exact: true });
    const add = dialog.getByRole('button', { name: 'Add task', exact: true });
    const tags = dialog.getByLabel('Tags', { exact: true }), notes = dialog.getByLabel('Notes (optional)', { exact: true });
    await tags.fill(' Intake ');
    await notes.fill(' ');
    await add.click();
    await expect(dialog.getByText(correction)).toBeVisible();
    await expect(dialog.getByLabel('Task title', { exact: true })).toHaveValue(fields.title);
    await expect(tags).toHaveValue(' Intake ');
    await expect(notes).toHaveValue(' ');
    await notes.fill('Intake done.');
    await add.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(fields.title, { exact: true })).toBeVisible();
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: due presence shows source facts separately from the new task`, async ({ page }) => {
  test.setTimeout(90_000);
  const host = await fixture(), team = scope === 'TEAM';
  let app = host.app, readerDir;
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const proposal = page.getByRole('region', { name: 'Current proposal' });
  const fact = 'The triggering task has a due date when its details are read';
  const revisions = () => host.db.prepare(`SELECT * FROM ${team ? 'team_revisions' : 'extension_revisions'} ORDER BY rowid`).all();
  const proofs = () => host.db.prepare(team ? 'SELECT revision_id,report FROM team_evidence ORDER BY rowid'
    : 'SELECT revision_id,payload AS report FROM extension_evidence ORDER BY rowid').all();
  async function reject(request, diagnostic, message, matches = 1) {
    const before = [revisions(), proofs()], count = host.repairs.length;
    await send(page, request);
    await expect(page.getByText(`${message} No proposal was made and no draft was saved.`, { exact: true }))
      .toHaveCount(matches, { timeout: 15_000 });
    await expect(page.getByRole('group', { name: 'Current request' }).getByRole('status')).toBeEmpty();
    expect(host.repairs.slice(count).map(repair => repair.diagnostics)).toEqual([[diagnostic]]);
    await expect(proposal).toHaveCount(0);
    await expect(page.getByText(/try again before confirming|TRIGGER_DUE_/)).toHaveCount(0);
    expect([revisions(), proofs()]).toEqual(before);
  }
  try {
    await enter(page, host, scope);
    const diagnostic = { code: 'TRIGGER_DUE_WITNESSES_REQUIRED', path: hookCasesPath(scope, 'TaskCreated') };
    const message = 'The examples don’t show when a due date changes what the rule does.';
    await reject(`${duePresenceRequest} missing witness`, diagnostic, message);
    await expect(saved).toHaveCount(0);
    if (!team) await reject(`${duePresenceRequest} masked arm`, diagnostic, message, 2);
    await send(page, duePresenceRequest);
    await expect(proposal.getByLabel('Grouped conditions')).toContainText(`${fact} or ${fact}`, { timeout: 20_000 });
    await expect(proposal.getByText('No due date. Do not link it. Leave it unassigned.')).toBeVisible();
    await proposal.getByText('Expected examples · Not checked').click();
    await expect(proposal.getByText(/Due 2026-03-08 10:30:09.417 UTC/).first()).toBeVisible();
    await expect(proposal.getByText(/ · No due date · /)).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible({ timeout: 25_000 });
    await expect(saved.getByLabel('Grouped conditions')).toContainText(`${fact} or ${fact}`);
    const issuerProof = proofs().at(-1);
    expect(JSON.parse(issuerProof.report).harness).toBe(TRIGGER_DUE_CHECK);
    const stages = ['After save', 'After completion'];
    const absence = 'The triggering task has no due date when its details are read';
    const dueCopy = (panel, stage) => panel.getByRole('region', { name: stage })
      .getByLabel('All conditions must match').getByRole('listitem');
    await send(page, `${duePresenceRequest} mixed`);
    for (const [i, stage] of stages.entries())
      await expect(dueCopy(proposal, stage).filter({ hasText: i === 0 ? absence : fact })).toHaveCount(1, { timeout: 20_000 });
    const { id: discussion, run_id: runId, version: expectedVersion, state, view } = host.db.prepare(
      "SELECT id,run_id,version,state,view FROM authoring_conversations WHERE status='AWAITING_USER'").get();
    const mixed = JSON.parse(view).proposal;
    expect(mixed.qualification).toBe(TRIGGER_DUE_CHECK);
    expect(mixed.description.TaskCreated.conditions).toContainEqual({ field: 'duePresence', value: 'absent', step: 'inspection' });
    const proposed = await Promise.all(stages.map(stage => dueCopy(proposal, stage).allTextContents()));
    const { targetKey, sessionId } = JSON.parse(state), discussionId = team ? discussion : undefined;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const path = `${host.origin}/api/shared-studio/${encodeURIComponent(targetKey)}${team ? `?discussion=${discussionId}` : ''}`;
    const current = await page.request.get(path, { headers: { 'x-session-context': contextToken } });
    expect(current.ok()).toBe(true);
    const { conversation: original } = await current.json();
    expect(original).toMatchObject({ runId, version: expectedVersion });
    const offerDigest = original.offer.digest;

    // Exercise the same app with the single issuance switch off, in an isolated module tree.
    const root = fileURLToPath(new URL('../../', import.meta.url));
    mkdirSync(join(root, 'build'), { recursive: true });
    readerDir = mkdtempSync(join(root, 'build', 'due-reader-'));
    for (const path of ['src', 'keir', 'vendor', 'extensions']) cpSync(join(root, path), join(readerDir, path), { recursive: true });
    const authoringPath = join(readerDir, 'src/shared-completion-authoring.mjs');
    const authoring = readFileSync(authoringPath, 'utf8'), enabled = 'const issueTriggerDuePresence = true;';
    assert.equal(authoring.split(enabled).length, 2);
    writeFileSync(authoringPath, authoring.replace(enabled, 'const issueTriggerDuePresence = false;'));
    const fromReader = name => import(pathToFileURL(join(readerDir, `src/${name}.mjs`)).href);
    const [{ createAuthoringService }, { createLifecycle: readerLifecycle }, { createTeamCapability }, { createApp: createReaderApp }] =
      await Promise.all(['authoring-service', 'extension-lifecycle', 'team-capability', 'app'].map(fromReader));
    await app.close();
    // Keep the original lease for pending Confirm. Restarting the HTTP app changes the browser session.
    const lease = { sessionId, current: () => true };
    const compiler = createCompiler(), lifecycle = readerLifecycle(host.db, { compiler });
    const capability = createTeamCapability(host.db, { compiler });
    const service = createAuthoringService({ db: host.db, lifecycle, teamCapability: capability, sharedCompletionCompiler: compiler,
      config: readAuthoringConfig({}), providerFactory() { throw new Error('Confirm must not call a provider'); } });
    try {
      const api = service.sharedCompletion;
      const { conversation } = api.read('maya', targetKey, lease, discussionId);
      expect(conversation).toMatchObject({ runId, version: expectedVersion, offer: { digest: offerDigest } });
      const result = await api.confirm('maya', targetKey, { runId, expectedVersion, offerDigest }, lease, undefined, discussionId);
      expect(result.conversation.confirmation).toMatchObject({ status: 'CHECKED', eligible: true });
    } finally {
      await service.close();
      await capability.close();
    }
    const readerProofs = proofs();
    expect(readerProofs).toHaveLength(2);
    expect(readerProofs[0]).toEqual(issuerProof);
    const { revision_id: revision, report } = readerProofs[1];
    const projectId = team ? host.team.id : taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
    expect(JSON.parse(report).harness).toBe(TRIGGER_DUE_CHECK);
    expect(bundleProofMatches(savedBundle(host.db, scope, projectId, revision), revision, JSON.parse(report))).toBe(true);

    app = await host.start(host.db, createReaderApp);
    await page.reload();
    const signIn = page.getByRole('button', { name: /Continue as Maya/ });
    await expect(signIn.or(saved)).toBeVisible();
    if (await signIn.isVisible()) await signIn.click();
    for (const [i, stage] of stages.entries()) await expect(dueCopy(saved, stage)).toHaveText(proposed[i]);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
    expect(proofs()).toEqual(readerProofs);
    await reject(duePresenceRequest, { code: 'TRIGGER_DUE_CHECK_UNAVAILABLE', path: team ? '/hooks/TaskCreated/binding' : '/bindings/TaskCreated' },
      'Daymark can’t verify this due-date condition for the requested rule.');
    const requests = host.requests.length;
    if (team) {
      await expect(saved.getByText('This request created no draft. The earlier saved rule is unchanged.')).toBeVisible();
      await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
      await expect(saved.getByText('Draft · Off', { exact: true })).toBeVisible();
      await saved.getByRole('button', { name: 'Open earlier saved rule' }).click();
    }
    for (const [i, stage] of stages.entries()) await expect(dueCopy(saved, stage)).toHaveText(proposed[i]);
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeVisible();
    expect(host.requests).toHaveLength(requests);
  } finally {
    await app.close();
    host.db.close();
    if (readerDir) rmSync(readerDir, { recursive: true, force: true });
  }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: normalized source tag in Studio and HTTP readback`, async ({ page }, info) => {
  const host = await fixture({ loseWrite: true });
  try {
    await page.setViewportSize(scope === 'TEAM' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, addTagRequest);
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card.getByText('Add tag “café” to the completed task. Keep its other fields as they are.')).toBeVisible();
    const shownTags = ['“samples⟦U+200B⟧”', '“samples⟦U+27E6⟧u+200b⟧”'];
    async function checkExamples(panel, checked = false) {
      const guards = panel.getByRole('list', { name: 'All conditions must match' });
      for (const tag of shownTags) await expect(guards.getByText(`Exact tag: ${tag}`, { exact: true })).toBeVisible();
      await expect(guards.getByText('The triggering task has no due date when its details are read')).toBeVisible();
      const examples = panel.locator('details').filter({ hasText: checked ? 'Checked examples' : 'Expected examples · Not checked' });
      await examples.locator('summary').click();
      const rows = examples.getByRole('listitem');
      const skip = 'Do not update the completed task.';
      for (const [i, [due, outcome]] of [
        ['No due date', `Saved tags in order: ${shownTags.join(', ')}, “intake”, “café”.`],
        ['Due 2026-03-08 10:30:09.417 UTC', skip],
        ['No due date', skip],
        ['No due date', skip],
        ['No due date', skip],
        ['No due date', `Tags stay unchanged: “café”, ${shownTags.join(', ')}.`],
      ].entries()) {
        const row = rows.nth(i);
        await expect(row).toContainText(` · ${due} · `);
        await expect(row.getByText(`Expected: ${outcome}`, { exact: true })).toBeVisible();
        if (checked) await expect(row.getByText(`In the isolated example: ${outcome}`, { exact: true })).toBeVisible();
      }
    }
    await checkExamples(card);
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await checkExamples(saved, true);
    await page.screenshot({ path: info.outputPath('source-tag-proof.png') });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    const session = await (await page.request.get(host.origin + '/api/session')).json();
    const api = async (path, method = 'GET', data) => {
      const response = await page.request.fetch(host.origin + '/api/' + path, { method, data,
        headers: { origin: host.origin, 'x-session-context': session.contextToken, 'x-task-create-id': randomUUID() } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const projectId = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(p => p.mode === 'PERSONAL').id;
    const fields = { projectId, title: 'Archive sample', notes: 'Keep\0this', priority: 'low', dueAt: null };
    const task = await api('tasks', 'POST', { ...fields, tags: tagInput });
    const target = `tasks/${task.id}`, reaction = `${target}/reaction`;
    await api(`${target}/complete`, 'POST', {});
    await expect.poll(async () => (await api(reaction)).outcome?.classification).toBe('UNCERTAIN');
    const uncertain = await api(reaction);
    expect(uncertain.receipt.value.id).toBe(task.id);
    expect(uncertain.observation.updated).toMatchObject({ before: { tags: tagInput }, after: { tags: [...tagInput, 'café'] } });
    expect(await api(target)).toMatchObject({ ...fields, tags: [...tagInput, 'café'] });
    await api(target, 'PATCH', { tags: ['human'] });
    const reconciled = await api(`${reaction}/reconcile`, 'POST', {});
    expect(reconciled.originalKey).toBe(uncertain.originalKey);
    expect(reconciled.outcome).toEqual(uncertain.outcome);
    expect(reconciled.reconciliation.receipt).toEqual(uncertain.receipt);
    expect(reconciled.reconciliation.observation).toEqual(uncertain.observation);
    await api(`${target}/complete`, 'POST', {});
    expect(host.writes()).toBe(1);
    expect(await api(target)).toMatchObject({ ...fields, tags: ['human'] });
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: exact source due date in Studio and HTTP readback`, async ({ page }, info) => {
  const clear = scope === 'TEAM', from = clear ? sourceDueInstant : null, to = clear ? null : sourceDueInstant;
  const host = await fixture({ loseWrite: true });
  try {
    await page.setViewportSize(clear ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, sourceDueRequest(clear));
    const card = page.getByRole('region', { name: 'Current proposal' });
    const promised = clear ? 'Clear the completed task’s due date.' : 'Set the completed task’s due date to 2026-03-08 10:30:09.417 UTC.';
    await expect(card.getByText(promised + ' Keep its other fields as they are.')).toBeVisible();
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    const observed = clear ? ['Clear the due date. No due date remains.', 'Still no due date.']
      : ['Set the due date to 2026-03-08 10:30:09.417 UTC.', 'Due date stays 2026-03-08 10:30:09.417 UTC.'];
    for (const outcome of [...observed, 'Do not update the completed task.'])
      await expect(saved.getByText(`In the isolated example: ${outcome}`, { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('source-due-proof.png') });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    const session = await (await page.request.get(host.origin + '/api/session')).json();
    const api = async (path, method = 'GET', data) => {
      const response = await page.request.fetch(host.origin + '/api/' + path, { method, data,
        headers: { origin: host.origin, 'x-session-context': session.contextToken, 'x-task-create-id': randomUUID() } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const projectId = clear ? host.team.id : taskService(host.db).listProjects('maya').find(p => p.mode === 'PERSONAL').id;
    const fields = { projectId, title: 'Return samples', priority: 'low', tags: ['samples'], notes: 'Keep\0these notes' };
    const task = await api('tasks', 'POST', { ...fields, dueAt: from });
    const target = `tasks/${task.id}`, reaction = `${target}/reaction`;
    await api(`${target}/complete`, 'POST', {});
    await expect.poll(async () => (await api(reaction)).outcome?.classification).toBe('UNCERTAIN');
    const uncertain = await api(reaction);
    expect(uncertain.receipt.value.id).toBe(task.id);
    expect(uncertain.observation.updated).toMatchObject({ before: { dueAt: from }, after: { dueAt: to } });
    expect(await api(target)).toMatchObject({ ...fields, dueAt: to });
    await api(target, 'PATCH', { dueAt: occurredAt });
    const observedLater = await api(`${reaction}/reconcile`, 'POST', {});
    expect(observedLater.originalKey).toBe(uncertain.originalKey);
    expect(observedLater.outcome).toEqual(uncertain.outcome);
    expect(observedLater.reconciliation.receipt).toEqual(uncertain.receipt);
    expect(observedLater.reconciliation.observation).toEqual(uncertain.observation);
    await api(`${target}/complete`, 'POST', {});
    expect(host.writes()).toBe(1);
    expect(await api(target)).toMatchObject({ ...fields, dueAt: occurredAt });
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: source priority examples and HTTP receipt readback`, async ({ page }, info) => {
  let lose = false;
  const host = await fixture({ loseWrite: () => lose });
  try {
    await page.setViewportSize(scope === 'TEAM' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, priorityRequest);
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card.getByText('Set the completed task’s priority to high. Keep its other fields as they are.')).toBeVisible();
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    for (const result of ['Change priority from normal to high.', 'Priority stays high.', 'Do not update the completed task.'])
      await expect(saved.getByText(`In the isolated example: ${result}`, { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('source-priority-proof.png') });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now')).toBeVisible();
    const session = await (await page.request.get(host.origin + '/api/session')).json();
    const api = async (path, method = 'GET', data) => {
      const response = await page.request.fetch(host.origin + '/api/' + path, { method, data,
        headers: { origin: host.origin, 'x-session-context': session.contextToken, 'x-task-create-id': randomUUID() } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const projectId = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(p => p.mode === 'PERSONAL').id;
    const create = priority => api('tasks', 'POST', { projectId, title: 'Send summary', notes: 'Keep\0this', tags: ['urgent'], priority, dueAt: occurredAt });
    const settle = async task => {
      await api(`tasks/${task.id}/complete`, 'POST', {});
      await expect.poll(async () => (await api(`tasks/${task.id}/reaction`)).state).toBe('FINISHED');
      return api(`tasks/${task.id}/reaction`);
    };
    const normal = await create('normal'), written = await settle(normal);
    expect(written.outcome.classification, JSON.stringify(written)).toBe('COMPLETED');
    expect(written.observation.updated).toMatchObject({ id: normal.id, before: { priority: 'normal' }, after: { priority: 'high' } });
    const equal = await settle(await create('high'));
    expect(equal.observation.updated.before).toEqual(equal.observation.updated.after);
    host.db.exec(`CREATE TEMP TRIGGER test_missing_priority_fence AFTER INSERT ON shared_priority_fences
      BEGIN DELETE FROM shared_priority_fences WHERE source_id=NEW.source_id; END`);
    const rejected = await settle(await create('normal'));
    expect(rejected.outcome.classification).toBe('BUSINESS_REJECTION');
    expect(rejected.receipt).toBeNull();
    host.db.exec('DROP TRIGGER test_missing_priority_fence');
    lose = true;
    const task = await create('normal'), uncertain = await settle(task);
    expect(uncertain.outcome.classification).toBe('UNCERTAIN');
    expect(uncertain.receipt.value.id).toBe(task.id);
    const target = `tasks/${task.id}`;
    expect(await api(target)).toMatchObject({ priority: 'high', notes: 'Keep\0this', tags: ['urgent'], dueAt: occurredAt, projectId });
    await api(target, 'PATCH', { priority: 'low' });
    const before = host.writes();
    const observation = await api(`${target}/reaction/reconcile`, 'POST', {});
    expect(observation.originalKey).toBe(uncertain.originalKey);
    expect(observation.outcome).toEqual(uncertain.outcome);
    expect(observation.reconciliation.receipt).toEqual(uncertain.receipt);
    expect(observation.reconciliation.observation).toEqual(uncertain.observation);
    await api(`${target}/complete`, 'POST', {});
    expect(host.writes()).toBe(before);
    expect((await api(target)).priority).toBe('low');
  } finally { await host.app.close(); host.db.close(); }
});

test('same-project exact lookup is readable and checks both outcomes', async ({ page }, info) => {
  const host = await fixture();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await enter(page, host, 'TEAM');
    await send(page, lookupRequest);
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card.getByText('No open task titled “Dispatch audit” in the completed task’s project (exact, case-sensitive title).')).toBeVisible();
    await expect(card.getByText(/not a uniqueness guarantee/)).toBeVisible();
    const distinctTitles = async region => {
      const open = region.getByText(/^Already open in this project:/).last();
      await expect(open.getByText('“A⟦U+0000⟧B”', { exact: true })).toBeVisible();
      await expect(open.getByText('“A⟦U+27E6⟧U+0000⟧B”', { exact: true })).toBeVisible();
      return open;
    };
    await card.getByText('Expected examples · Not checked').click();
    await distinctTitles(card);
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    await saved.getByText('Checked examples').click();
    const open = await distinctTitles(saved);
    await expect(saved.getByText('Finish dispatch⟦U+200B⟧', { exact: true }).first()).toBeVisible();
    await expect(saved.getByText('In the isolated example: Create nothing.', { exact: true })).toBeVisible();
    await expect(saved.getByText(/In the isolated example: Create “Dispatch audit” in the same project/)).toBeVisible();
    const gapWidths = await open.locator('.exact-title').evaluateAll(nodes => nodes
      .filter(node => /Dispatch +audit/u.test(node.textContent))
      .map(node => {
        const range = document.createRange(), gap = / +/u.exec(node.textContent);
        range.setStart(node.firstChild, gap.index);
        range.setEnd(node.firstChild, gap.index + gap[0].length);
        return range.getBoundingClientRect().width;
      }));
    expect(gapWidths).toHaveLength(2);
    expect(gapWidths[0]).toBeGreaterThan(0);
    expect(gapWidths[1] / gapWidths[0]).toBeCloseTo(2, 1);
    await expect(saved.locator('li .exact-title').first()).toHaveCSS('white-space', 'break-spaces');
    await expect(saved).not.toContainText(/tasks\.openMatch|sha256:/);
    await page.screenshot({ path: info.outputPath('lookup-proof.png') });
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const mode of ['and-create', 'and-update', 'or', 'grouped-or'])
test(`${scope}: positive exact open-title lookup ${mode}`, async ({ page, browser }) => {
  const host = await fixture(), team = scope === 'TEAM';
  const grouped = mode === 'grouped-or', disjunction = grouped || mode === 'or', create = mode !== 'and-update';
  try {
    await page.setViewportSize(team ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, grouped ? groupedLookupRequest : disjunction ? orLookupRequest : positiveLookupRequest(create));
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const condition = grouped ? /When \( \( Priority: high and Exact tag: “stock” \) or An open task titled “Restock checklist”/
      : disjunction ? /When \( Priority: high or An open task titled “Restock checklist”/
        : /An open task titled “Restock checklist”.*exact, case-sensitive title/;
    await expect(proposal.getByText(condition)).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(saved.getByText(condition)).toBeVisible();
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(create ? /In the isolated example: Create “Count remaining stock”/ : /In the isolated example: Saved priority: high.*count/))
      .toHaveCount(disjunction ? 3 : 1);
    await expect(saved.getByText(create ? /In the isolated example: Create nothing/ : /In the isolated example: Do not update/))
      .toHaveCount(mode === 'or' ? 1 : 3);
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByText('In use now', { exact: true })).toBeVisible();
    const projectId = host.requests.at(-1).currentContext.beforeCreateProjects[0].id;
    if (team && mode === 'and-create') {
      const member = await browser.newContext();
      try {
        const headers = await signIn(member.request, host, 'leo');
        expect((await member.request.get(`${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${projectId}`)}`, { headers })).status()).toBe(403);
      } finally { await member.close(); }
    }
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    async function native(path, data) {
      const response = await page.request.fetch(`${host.origin}/api/${path}`, { method: data ? 'POST' : 'GET', data,
        headers: { origin: host.origin, 'x-session-context': contextToken, ...(path === 'tasks' && { 'x-task-create-id': randomUUID() }) } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    }
    const make = (title, priority = 'normal', tags = []) => native('tasks', { projectId, title, priority, tags });
    const run = async (title, priority = 'high', tags = []) => {
      const task = await make(title, priority, tags);
      if (create) await native(`tasks/${task.id}/complete`, {});
      const reaction = `tasks/${task.id}/reaction${create ? '' : '?trigger=TaskCreated'}`;
      await expect.poll(async () => (await native(reaction)).state).toBe('FINISHED');
      return { task, reaction, result: await native(reaction) };
    };
    await make(restockTitle + 's');
    const skipped = await run('Inspect delivery', mode === 'or' ? 'low' : 'high');
    expect(skipped.result).toMatchObject({ receipt: null, outcome: { classification: 'COMPLETED', result: { status: 'NO_OP' } } });
    const tags = grouped ? ['stock'] : [];
    if (disjunction) {
      if (grouped) expect((await run('Inspect delivery', 'low', tags)).result.receipt).toBeNull();
      const independent = (await run('Inspect delivery', 'high', tags)).result.receipt;
      expect(independent).toMatchObject({ effect: 'CONFIRMED' });
      expect(await native(`tasks/${independent.value.id}`)).toMatchObject({ projectId, title: stockTitle });
    } else expect((await run('Inspect delivery', 'low')).result.receipt).toBeNull();
    const witness = await make(restockTitle);
    const matched = await run('Inspect delivery', disjunction ? 'low' : 'high');
    expect(matched.result.receipt).toMatchObject({ effect: 'CONFIRMED' });
    const affected = await native(`tasks/${matched.result.receipt.value.id}`);
    expect(affected).toMatchObject(create ? { projectId, title: stockTitle } : { id: matched.task.id, projectId, tags: ['count'] });
    expect(await native(matched.reaction)).toMatchObject({ originalKey: matched.result.originalKey, receipt: matched.result.receipt });
    if (disjunction) expect((await run('Inspect delivery', 'high', tags)).result.receipt).toMatchObject({ effect: 'CONFIRMED' });
    else expect((await run('Inspect delivery', 'low')).result.receipt).toBeNull();
    if (create) {
      await native(`tasks/${witness.id}/complete`, {});
      expect((await run('Inspect delivery', disjunction ? 'low' : 'high')).result.receipt).toBeNull();
    }
    expect(host.writes()).toBe(disjunction ? 3 : 1);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const [scope, mode] of [['PERSONAL', 'valid'], ['TEAM', 'valid'], ['PERSONAL', 'missing'], ['TEAM', 'wrong']])
test(`${scope}: eight tag alternatives ${mode} examples`, async ({ page }) => {
  const host = await fixture();
  try {
    await enter(page, host, scope);
    await send(page, `${eightTagRequest} ${mode}`);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    const saved = page.getByRole('region', { name: 'Saved draft' });
    if (mode === 'missing') {
      await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
      await expect(proposal).toHaveCount(0);
      await expect(saved).toHaveCount(0);
      expect(host.requests).toHaveLength(1);
      expect(host.repairs.map(repair => repair.diagnostics)).toEqual([[{ code: 'OR_WITNESSES_REQUIRED', path: '/cases/TaskCompleted' }]]);
      expect(host.writes()).toBe(0);
      return;
    }
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/In the isolated example:/)).toHaveCount(9);
    if (mode === 'valid') {
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('status')).toHaveText('Approved · Off');
      await page.reload();
      await expect(saved.getByRole('status')).toHaveText('Approved · Off');
      await saved.getByText('Checked examples').click();
      await expect(saved.getByText(/In the isolated example: Create “Count remaining stock”/)).toHaveCount(8);
      await expect(saved.getByText(/In the isolated example: Create nothing/)).toHaveCount(1);
    } else await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    expect(host.requests).toHaveLength(1);
    expect(host.repairs).toHaveLength(0);
    expect(host.writes()).toBe(0);
    expect(host.db.prepare('SELECT count(*) n FROM team_selections WHERE revision_id IS NOT NULL').get().n).toBe(0);
    expect(host.db.prepare('SELECT count(*) n FROM extension_selections WHERE revision_id IS NOT NULL').get().n).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team unresolved turns keep the earlier rule behind an explicit action at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  try {
    await enter(page, host, 'TEAM');
    await send(page, `${eightTagRequest} valid`);
    await page.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    const revision = host.db.prepare('SELECT revision_id,draft_version FROM team_drafts WHERE project_id=?');
    const original = revision.get(host.team.id);
    const open = saved.getByRole('button', { name: 'Open earlier saved rule' });
    const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
    const name = saved.getByRole('heading', { name: `Create “${stockTitle}”` });
    const noDraft = saved.getByText('This request created no draft. The earlier saved rule is unchanged.');
    const jump = page.getByRole('button', { name: 'Jump to latest' });
    const plain = 'Should this apply to tasks already in the project?';
    await send(page, plain);
    await expect(page.getByText(`Reply to ${plain}`, { exact: true })).toBeVisible();
    await expect(open).toBeInViewport();
    await expect(name).toBeInViewport();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);
    await open.click();
    await expect(turnOn).toBeInViewport();

    await send(page, teamScopeQuestion);
    await expect(page.getByText('Which tasks should this cover?', { exact: true })).toBeVisible();
    if (await jump.isVisible()) await jump.click();
    await expect(open).toBeInViewport();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);

    await send(page, teamInterruptedQuestion);
    const readback = page.getByRole('button', { name: 'Check saved work', exact: true });
    await expect(readback).toBeVisible();
    const read = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname.startsWith('/api/shared-studio/'));
    await readback.click();
    expect((await (await read).json()).conversation.code).toBe('PROVIDER_REPLY_BODY_INTERRUPTED');
    await expect(page.getByRole('status').filter({ hasText: 'Checked. This message is saved; no new proposal was received.' })).toBeVisible();
    await expect(turnOn).toHaveCount(0);
    await expect(noDraft).toHaveCount(0);
    expect(host.requests).toHaveLength(4);

    await send(page, `${eightTagRequest} missing`);
    await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
    if (await jump.isVisible()) await jump.click();
    await expect(noDraft).toBeInViewport();
    await expect(open).toBeInViewport();
    await expect(name).toBeInViewport();
    await expect(saved.getByText('Version 1', { exact: true })).toBeVisible();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await expect(turnOn).toHaveCount(0);
    await expect(saved.getByText('Checked examples')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Current proposal' })).toHaveCount(0);
    expect(revision.get(host.team.id)).toEqual(original);
    expect(host.db.prepare('SELECT revision_id FROM team_selections WHERE project_id=?').get(host.team.id).revision_id).toBeNull();

    await open.press('Enter');
    await expect(name).toBeFocused();
    await expect(turnOn).toBeInViewport();
    await expect(saved.getByText('Checked examples')).toBeVisible();
    await turnOn.click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await send(page, `${eightTagRequest} missing`);
    await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toHaveCount(2);
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await expect(saved.getByRole('button', { name: 'Turn off for new tasks' })).toBeEnabled();
    expect(revision.get(host.team.id)).toEqual(original);
    expect(host.requests).toHaveLength(6);
    expect(host.repairs).toHaveLength(2);
    expect(host.writes()).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team upgrade restores an unchanged offer after a known Confirm rejection at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const release = Promise.withResolvers();
  let posts = 0;
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await expect(confirm).toBeEnabled();
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const a = (await (await page.request.get(studio, { headers })).json()).conversation;
    await page.route(url => url.href.split('?')[0] === `${studio}/confirm`, route => {
      posts++;
      return route.fulfill({ status: 409, json: { message: 'Studio is busy.' } });
    });
    const interrupted = url => url.href === `${studio}?discussion=${a.id}`;
    await page.route(interrupted, async route => {
      await release.promise;
      await route.abort().catch(() => {});
    }, { times: 1 });
    await confirm.click();
    const scopedKey = await page.evaluate(id => Object.keys(sessionStorage).find(key => key.endsWith(`:${id}:confirm`)), a.id);
    await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key))?.rejected, scopedKey)).toBe(true);
    const base = scopedKey.slice(0, -`:${a.id}:confirm`.length);
    const legacyKey = `${base}:confirm`;
    const marker = await page.evaluate(({ scopedKey, legacyKey, base }) => {
      const marker = sessionStorage.getItem(scopedKey);
      sessionStorage.setItem(legacyKey, marker);
      sessionStorage.removeItem(scopedKey);
      sessionStorage.removeItem(`${base}:discussion`);
      return marker;
    }, { scopedKey, legacyKey, base });
    let b;
    if (width === 390) {
      const response = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
        operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: 'Later discussion B',
      } });
      expect(response.status()).toBe(200);
      b = (await response.json()).conversation;
      expect(b.version).toBe(a.version);
    }
    await page.reload();
    release.resolve();
    const recover = page.getByRole('button', { name: 'Read earlier confirmation', exact: true });
    if (!await recover.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    await expect(recover).toBeEnabled();
    const query = new URLSearchParams({ runId: a.runId, expectedVersion: String(a.version), offerDigest: a.offer.digest });
    const endpoint = `${studio}/discussions/confirmation`;
    expect((await page.request.get(`${endpoint}?${query}`, { headers })).status()).toBe(404);
    const storage = key => page.evaluate(key => sessionStorage.getItem(key), key);
    expect(await storage(legacyKey)).toBe(marker);
    if (b) expect(await storage(`${base}:${b.id}:confirm`)).toBeNull();
    const recovered = page.waitForResponse(response => response.url().startsWith(`${endpoint}?`) && response.request().method() === 'GET');
    await recover.click();
    const response = await recovered;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.conversation).toMatchObject({ id: a.id, runId: a.runId, version: a.version, offer: { digest: a.offer.digest },
      canConfirm: true, confirmation: null });
    expect(result.recoveredConfirm.receipt).toBeNull();
    await expect(confirm).toBeEnabled();
    await expect(page.getByText('Confirmation was not accepted. The same offer is still available.', { exact: true })).toBeVisible();
    expect(await storage(legacyKey)).toBeNull();
    const wrong = new URLSearchParams(query);
    wrong.set('offerDigest', 'sha256:' + '0'.repeat(64));
    expect((await page.request.get(`${endpoint}?${wrong}&rejected=true`, { headers })).status()).toBe(404);
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team upgrade recovers the legacy Confirm in A after B exists at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture({ lost: () => true }), other = await browser.newContext();
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) posts++;
  });
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await confirm.click();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const a = (await (await page.request.get(studio, { headers })).json()).conversation;
    expect(a.confirmation.status).toBe('CHECKED');
    const { legacyKey, marker } = await page.evaluate(id => {
      const scoped = Object.keys(sessionStorage).find(key => key.endsWith(`:${id}:confirm`));
      const marker = sessionStorage.getItem(scoped);
      const base = scoped.slice(0, -`:${id}:confirm`.length), legacyKey = `${base}:confirm`;
      sessionStorage.setItem(legacyKey, marker);
      sessionStorage.removeItem(scoped);
      sessionStorage.removeItem(`${base}:discussion`);
      return { legacyKey, marker };
    }, a.id);
    const pending = JSON.parse(marker);
    expect(pending).toMatchObject({ runId: a.runId, expectedVersion: a.version });
    const newTurn = await page.request.post(`${studio}/turn?discussion=new`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 1, text: 'Later Team discussion B',
    } });
    expect(newTurn.status()).toBe(200);
    const b = (await newTurn.json()).conversation;
    expect(b.version).toBe(a.version);
    expect(b.id).not.toBe(a.id);
    await page.reload();
    const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
    if (!await box.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    await expect(page.getByText('Later Team discussion B', { exact: true })).toBeVisible();
    const storage = key => page.evaluate(key => sessionStorage.getItem(key), key);
    const bKey = legacyKey.replace(/:confirm$/, `:${b.id}:confirm`);
    expect(await storage(bKey)).toBeNull();
    expect(await storage(legacyKey)).toBe(marker);

    const recover = page.getByRole('button', { name: 'Read earlier confirmation', exact: true });
    const isRecovery = url => url.pathname.endsWith('/discussions/confirmation');
    await page.route(isRecovery, route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } }), { times: 1 });
    await recover.click();
    await expect(page.getByRole('alert')).toContainText('The earlier confirmation could not be verified');
    expect(await storage(legacyKey)).toBe(marker);
    expect(await storage(bKey)).toBeNull();

    await page.route(url => url.href === `${studio}?discussion=${b.id}`, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response }).catch(() => {}); // Switching discussions can abort the old GET.
    }, { times: 1 });
    await page.getByRole('button', { name: 'Read saved state', exact: true }).click();
    expect((await held.promise).conversation.id).toBe(b.id);
    const recovered = page.waitForResponse(response => isRecovery(new URL(response.url())));
    await recover.click();
    const readback = await recovered;
    expect(readback.request().method()).toBe('GET');
    expect((await readback.json()).conversation.id).toBe(a.id);
    release.resolve();
    await expect(page.getByText('Propose a follow-up.', { exact: true })).toBeVisible();
    await expect(page.getByText('Later Team discussion B', { exact: true })).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    expect(await storage(legacyKey)).toBeNull();
    expect(await storage(bKey)).toBeNull();

    const query = new URLSearchParams({ runId: pending.runId, expectedVersion: String(pending.expectedVersion), offerDigest: pending.offerDigest });
    const read = (params, request = page.request, auth = headers, path = studio) => request.get(`${path}/discussions/confirmation?${params}`, { headers: auth });
    for (const [key, value] of [['runId', b.runId], ['expectedVersion', String(a.version + 1)], ['offerDigest', 'sha256:' + '0'.repeat(64)]]) {
      const wrong = new URLSearchParams(query);
      wrong.set(key, value);
      expect((await read(wrong)).status()).toBe(404);
    }
    const anotherProject = taskService(host.db).createProject('maya', { name: 'Different Team', mode: 'TEAM' });
    expect((await read(query, page.request, headers, `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${anotherProject.id}`)}`)).status()).toBe(404);
    const member = await signIn(other.request, host, 'leo');
    expect((await read(query, other.request, member)).status()).toBe(403);
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    expect((await read(query, other.request, member)).status()).toBe(404);
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(1);
  } finally { release.resolve(); await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team keeps exact drafts and restores unassigned legacy text by choice at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  const restore = page.getByRole('button', { name: 'Restore earlier unsent text here', exact: true });
  const aDraft = 'Unsent text for discussion A', bDraft = 'Unsent text for discussion B';
  const legacy = 'Earlier unsent text without a discussion ID';
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/shared-studio/')) posts.push(request.url());
  });
  const read = key => page.evaluate(key => sessionStorage.getItem(key), key);
  async function resume(title) {
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('region', { name: 'Discussion history' }).getByRole('button', { name: title, exact: true }).click();
    await expect(box).toHaveCount(0);
    await expect(restore).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume this discussion' }).click();
  }
  async function reopen() {
    await page.reload();
    if (!await box.isVisible()) {
      await page.getByRole('button', { name: 'Customizations', exact: true }).click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
  }
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Discussion A');
    await expect(page.getByText('Reply to Discussion A', { exact: true })).toBeVisible();
    await box.fill(aDraft);
    const aKey = await page.evaluate(value => Object.keys(sessionStorage).find(key => sessionStorage.getItem(key) === value), aDraft);
    const base = aKey.slice(0, aKey.lastIndexOf(':'));
    const selectionKey = `${base}:discussion`;
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    await expect(box).toHaveValue('');
    await send(page, 'Discussion B');
    await expect(page.getByText('Reply to Discussion B', { exact: true })).toBeVisible();
    const bKey = `${base}:${await read(selectionKey)}`;
    expect(aKey).not.toBe(bKey);
    await page.evaluate(({ base, legacy, selectionKey }) => {
      sessionStorage.setItem(base, legacy);
      sessionStorage.removeItem(selectionKey);
    }, { base, legacy, selectionKey });

    await reopen();
    await expect(page.getByText('Discussion B', { exact: true })).toBeVisible();
    await expect(box).toHaveValue('');
    expect(await read(base)).toBe(legacy);
    expect(await read(aKey)).toBe(aDraft);
    expect(await read(bKey)).toBeNull();
    await box.fill(bDraft);
    await expect(restore).toHaveCount(0);
    await resume('Discussion A');
    await expect(box).toHaveValue(aDraft);
    await expect(restore).toHaveCount(0);
    expect(await read(bKey)).toBe(bDraft);

    await box.fill('');
    await expect(restore).toBeEnabled();
    if (width === 390) {
      await page.evaluate(key => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (this === sessionStorage && name === key) {
            Storage.prototype.setItem = set;
            throw new DOMException('Synthetic storage failure', 'QuotaExceededError');
          }
          return set.call(this, name, value);
        };
      }, aKey);
      await restore.click();
      await expect(page.getByRole('alert')).toContainText('Earlier unsent text is still saved separately');
      await expect(box).toHaveValue('');
      expect(await read(base)).toBe(legacy);
    }
    await restore.click();
    await expect(box).toHaveValue(legacy);
    expect(await read(aKey)).toBe(legacy);
    expect(await read(base)).toBeNull();
    expect(await read(bKey)).toBe(bDraft);
    await reopen();
    await expect(box).toHaveValue(legacy);
    await resume('Discussion B');
    await expect(box).toHaveValue(bDraft);
    await expect(restore).toHaveCount(0);
    expect(posts).toHaveLength(2);
    expect(posts.every(url => new URL(url).pathname.endsWith('/turn'))).toBe(true);
    expect(host.requests).toHaveLength(2);
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team fresh discussion recovers its first send and reads exact history at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture(), other = await browser.newContext();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const box = page.getByRole('textbox', { name: 'Message to Daymark assistant' });
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const rows = () => host.db.prepare("SELECT id,version FROM authoring_conversations WHERE json_extract(state,'$.targetKey')=?").all(`TEAM:${host.team.id}`);
  const selection = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(host.team.id);
  let firstOperation, posted = 0;
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await confirm.click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    const [earlier] = rows(), off = selection();
    const before = host.requests.length;
    await box.fill('Unsent edit in the first discussion');
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    await expect(box).toHaveValue('');
    await expect(saved.getByRole('button', { name: 'Open earlier saved rule' })).toBeVisible();
    expect(rows()).toEqual([earlier]);
    expect(selection()).toEqual(off);
    expect(host.requests.length).toBe(before);

    await page.route(url => url.href === `${studio}/turn?discussion=new`, async route => {
      posted++;
      firstOperation = route.request().postDataJSON().operationId;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort();
    }, { times: 1 });
    await box.fill('Another fresh Team request');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Check saved result' })).toBeEnabled();
    await expect.poll(() => host.requests.length).toBe(before + 1);
    expect(host.requests.at(-1).transcript.messages).toEqual([]);
    expect(host.requests.at(-1).currentContext.priorOffer).toBeUndefined();
    const first = rows().find(row => row.id !== earlier.id);
    expect(first.version).toBe(earlier.version);

    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    const get = path => page.request.get(studio + path, { headers });
    const post = (path, data) => page.request.post(studio + path, { headers, data });
    const original = await (await get(`?discussion=${first.id}`)).json();
    const newer = await post('/turn?discussion=new', { operationId: randomUUID(),
      expectedVersion: 0, expectedDraftVersion: 1, text: 'A later independent discussion' });
    expect(newer.status()).toBe(200);
    expect((await newer.json()).conversation.id).not.toBe(first.id);

    await page.reload();
    const customizations = page.getByRole('button', { name: 'Customizations', exact: true });
    if (!await box.isVisible()) {
      await customizations.click();
      await page.getByLabel('Personal or Team project').selectOption(host.team.id);
      await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    }
    const recoveryPath = `${studio}/discussions/operations/${firstOperation}`;
    const readResult = page.getByRole('button', { name: 'Check saved result' });
    if (width === 390) {
      await page.route(recoveryPath, route => route.fulfill({ status: 404, json: { code: 'DISCUSSION_UNAVAILABLE' } }), { times: 1 });
      await readResult.click();
      await expect(page.getByRole('alert')).toContainText('It has not been sent again.');
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    }
    const recovered = page.waitForResponse(response => response.url() === recoveryPath);
    await readResult.click();
    const readback = await recovered;
    expect(readback.request().method()).toBe('GET');
    expect((await readback.json()).operation).toMatchObject({ id: firstOperation, discussionId: first.id, runId: original.conversation.runId, version: 1 });
    await expect(page.getByText('Another fresh Team request', { exact: true })).toBeVisible();
    await expect(page.getByText('A later independent discussion', { exact: true })).toHaveCount(0);
    expect(posted).toBe(1);
    expect(rows()).toHaveLength(3);

    await page.getByRole('button', { name: 'History', exact: true }).click();
    const history = page.getByRole('region', { name: 'Discussion history' });
    await history.getByRole('button', { name: 'Propose a follow-up.', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Saved discussion · Read only' })).toBeVisible();
    await expect(page.getByText('The draft was saved and its examples matched.', { exact: true })).toBeVisible();
    await expect(box).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    await page.getByRole('button', { name: 'Resume this discussion' }).click();
    await expect(box).toHaveValue('Unsent edit in the first discussion');
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    const active = selection();
    await page.getByRole('button', { name: 'New discussion', exact: true }).click();
    await saved.getByRole('button', { name: 'Turn off for new tasks' }).click();
    await saved.getByRole('button', { name: 'Confirm stop for new tasks' }).click();
    await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    expect(selection()).toEqual({ revision_id: null, generation: active.generation + 1 });

    expect((await get('?discussion=not-a-discussion')).status()).toBe(404);
    expect((await get('/history?before=2&discussion=not-a-discussion')).status()).toBe(404);
    expect((await post('/turn', { operationId: randomUUID(), expectedVersion: first.version,
      expectedDraftVersion: 1, text: 'Ambiguous old client submission' })).status()).toBe(409);
    expect((await post(`/cancel?discussion=${earlier.id}`, { runId: original.conversation.runId, expectedVersion: first.version })).status()).toBe(409);
    expect((await post(`/confirm?discussion=${earlier.id}`, { runId: original.conversation.runId,
      expectedVersion: first.version, offerDigest: 'sha256:' + '0'.repeat(64) })).status()).toBe(409);
    const member = await signIn(other.request, host, 'leo');
    expect((await other.request.get(`${studio}/discussions/operations/${firstOperation}`, { headers: member })).status()).toBe(403);
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    expect((await other.request.get(`${studio}?discussion=${first.id}`, { headers: member })).status()).toBe(404);
    expect((await other.request.get(`${studio}/discussions/operations/${firstOperation}`, { headers: member })).status()).toBe(404);
    expect((await (await other.request.get(`${studio}/discussions`, { headers: member })).json()).items).toEqual([]);
    expect(host.writes()).toBe(0);
  } finally { await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team busy Confirm restores an unchanged offer by readback at ${width}`, async ({ page, browser }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture(), other = await browser.newContext();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  let releaseCompile, posts = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) posts++; });
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await expect(confirm).toBeEnabled();
    host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
    const headers = await signIn(other.request, host, 'leo');
    releaseCompile = host.hold();
    const otherTurn = await other.request.post(`${studio}/turn`, { headers, data: {
      operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0, text: `${eightTagRequest} valid`,
    } });
    expect(otherTurn.ok(), await otherTurn.text()).toBe(true);
    await expect.poll(host.awaiting).toBe(true);

    const rejected = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/confirm` && response.status() === 409);
    const readBack = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    await confirm.click();
    const input = (await rejected).request().postDataJSON();
    expect((await (await readBack).json()).conversation).toMatchObject({
      runId: input.runId, version: input.expectedVersion, offer: { digest: input.offerDigest }, canConfirm: true, confirmation: null,
    });
    await expect(confirm).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveText('Confirmation was not accepted. The same offer is still available.');
    expect(posts).toBe(1);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions').get().n).toBe(0);
    expect(host.compilations()).toBe(2);
  } finally { releaseCompile?.(); await other.close(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late Approved Off read preserves activation and Stop at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
  const stop = saved.getByRole('button', { name: 'Turn off for new tasks', exact: true });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/activate`) posts++; });
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await page.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await page.route(url => url.href.split('?')[0] === studio, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('button', { name: 'Read saved state' }).click();
    const old = await held.promise;
    expect(old.review.on).toBe(false);
    const activated = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/activate`);
    await turnOn.click();
    const current = await (await activated).json();
    expect(current.review).toMatchObject({ on: true, draftVersion: old.review.draftVersion });
    expect(current.conversation).toMatchObject({ runId: old.conversation.runId, version: old.conversation.version });
    await expect(stop).toBeEnabled();
    const late = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    release.resolve();
    expect((await (await late).json()).review.on).toBe(false);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await expect(turnOn).toHaveCount(0);
    await expect(stop).toBeEnabled();
    expect(posts).toBe(1);
    expect(host.writes()).toBe(0);
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late activation cannot undo a verified Stop at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  const studio = host.origin + '/api/shared-studio/' + encodeURIComponent(`TEAM:${host.team.id}`);
  const deactivate = `${host.origin}/api/projects/${host.team.id}/capability/deactivations`;
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const turnOn = saved.getByRole('button', { name: 'Turn on', exact: true });
  const stop = saved.getByRole('button', { name: 'Turn off for new tasks', exact: true });
  const selection = () => host.db.prepare('SELECT revision_id,generation FROM team_selections WHERE project_id=?').get(host.team.id);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let activations = 0, stops = 0;
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    if (request.url().split('?')[0] === `${studio}/activate`) activations++;
    if (request.url() === deactivate) stops++;
  });
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await page.getByRole('button', { name: 'Confirm and check' }).click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await page.route(url => url.href.split('?')[0] === `${studio}/activate`, async route => {
      const response = await route.fetch();
      held.resolve(await response.json());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await turnOn.click();
    const older = await held.promise;
    const active = selection();
    expect(older.review.activeTeam).toMatchObject({ status: 'on', generation: active.generation });
    expect(active.revision_id).not.toBeNull();

    await page.getByRole('button', { name: 'Read saved state' }).click();
    await stop.click();
    const offRead = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    await saved.getByRole('button', { name: 'Confirm stop for new tasks' }).click();
    await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    const stopped = { revision_id: null, generation: active.generation + 1 };
    expect((await (await offRead).json()).review.activeTeam).toEqual({ status: 'off', generation: stopped.generation });
    expect(selection()).toEqual(stopped);
    const late = page.waitForResponse(response => response.url().split('?')[0] === `${studio}/activate`);
    release.resolve();
    expect((await (await late).json()).review.on).toBe(true);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(saved.getByText('Approved · Off', { exact: true })).toBeVisible();
    await expect(turnOn).toBeEnabled();
    await expect(stop).toHaveCount(0);
    expect(selection()).toEqual(stopped);
    expect([activations, stops, host.writes()]).toEqual([1, 1, 0]);
  } finally { release.resolve(); await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Team late pre-Confirm snapshot cannot reopen a settled offer at ${width}`, async ({ page, browser }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  let dropReply = false, releaseCompile;
  const staleHeld = Promise.withResolvers(), staleRelease = Promise.withResolvers();
  const host = await fixture({ lost: () => dropReply });
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const saved = page.getByRole('region', { name: 'Saved draft' });
  const confirm = page.getByRole('button', { name: 'Confirm and check' });
  const read = page.getByRole('button', { name: 'Read saved state', exact: true });
  let confirmations = 0;
  page.on('request', request => { if (request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`) confirmations++; });
  try {
    await enter(page, host, 'TEAM');
    await send(page, `${eightTagRequest} valid`);
    await confirm.click();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    await send(page, 'Propose a follow-up.');
    await expect(confirm).toBeEnabled();
    await page.route(url => url.href.split('?')[0] === studio, async route => {
      const response = await route.fetch();
      staleHeld.resolve(await response.json());
      await staleRelease.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await read.click();
    const stale = await staleHeld.promise;
    expect(stale.conversation).toMatchObject({ status: 'AWAITING_USER', canConfirm: true });
    releaseCompile = host.hold();
    dropReply = true;
    await confirm.click();
    await expect.poll(host.awaiting).toBe(true);
    await expect(page.getByText('Saving and checking the confirmed offer…', { exact: true })).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
    await expect(page.getByText(/No draft was saved|This request created no draft/)).toHaveCount(0);
    releaseCompile();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    await read.click();
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    const late = page.waitForResponse(response => response.url().split('?')[0] === studio && response.request().method() === 'GET');
    staleRelease.resolve();
    expect((await (await late).json()).conversation.offer.digest).toBe(stale.conversation.offer.digest);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(confirm).toHaveCount(0);
    await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();

    dropReply = false;
    const other = await browser.newContext();
    try {
      host.db.prepare("UPDATE project_members SET role='ADMIN' WHERE user_id='leo' AND project_id=?").run(host.team.id);
      const headers = await signIn(other.request, host, 'leo');
      const turn = await other.request.post(`${studio}/turn`, { headers, data: { operationId: randomUUID(), expectedVersion: 0,
        expectedDraftVersion: 2, text: `${eightTagRequest} valid` } });
      expect(turn.ok(), await turn.text()).toBe(true);
      let offer;
      await expect.poll(async () => {
        ({ conversation: offer } = await (await other.request.get(studio, { headers })).json());
        return offer?.canConfirm;
      }).toBe(true);
      const result = await other.request.post(`${studio}/confirm`, { headers, data: { runId: offer.runId,
        expectedVersion: offer.version, offerDigest: offer.offer.digest } });
      expect(result.ok(), await result.text()).toBe(true);
      const { review } = await result.json();
      const approval = await other.request.post(`${studio}/approve`, { headers, data: { token: review.token } });
      expect(approval.ok(), await approval.text()).toBe(true);
    } finally { await other.close(); }
    await read.click();
    await expect(saved.getByText('Version 3', { exact: true })).toBeVisible();
    const open = saved.getByRole('button', { name: 'Open saved rule', exact: true });
    const activate = saved.getByRole('button', { name: 'Turn on', exact: true });
    await expect(open).toBeInViewport();
    await expect(saved.getByRole('button', { name: 'Open earlier saved rule' })).toHaveCount(0);
    await expect(activate).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('newer-team-rule-closed.png') });
    await open.press('Enter');
    await expect(saved.getByRole('heading')).toBeFocused();
    await expect(activate).toBeInViewport();
    await expect(activate).toBeEnabled();
    await page.screenshot({ path: info.outputPath('newer-team-rule-open.png') });
    expect(confirmations).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions WHERE project_id=?').get(host.team.id).n).toBe(3);
    expect(host.requests).toHaveLength(3);
    expect(host.writes()).toBe(0);
  } finally { staleRelease.resolve(); releaseCompile?.(); await page.close(); await host.app.close(); host.db.close(); }
});

test('an unrelated later receipt cannot settle a lost Confirm; exact paged history can', async ({ page }) => {
  let dropReply = true;
  const host = await fixture({ lost: () => dropReply });
  const studio = `${host.origin}/api/shared-studio/${encodeURIComponent(`TEAM:${host.team.id}`)}`;
  const read = page.getByRole('button', { name: 'Read saved state', exact: true });
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    const pendingRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().split('?')[0] === `${studio}/confirm`);
    await page.getByRole('button', { name: 'Confirm and check' }).click();
    const pending = (await pendingRequest).postDataJSON();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    dropReply = false;
    const { contextToken } = await (await page.request.get(`${host.origin}/api/session`)).json();
    const headers = { origin: host.origin, 'x-session-context': contextToken };
    let version = pending.expectedVersion;
    async function turn(text, ready) {
      const result = await page.request.post(`${studio}/turn`, { headers, data: {
        operationId: randomUUID(), expectedVersion: version++, expectedDraftVersion: 1, text,
      } });
      expect(result.ok(), await result.text()).toBe(true);
      let latest;
      await expect.poll(async () => {
        ({ conversation: latest } = await (await page.request.get(studio, { headers })).json());
        return latest?.status;
      }, { intervals: [50, 100] }).toBe(ready);
      return latest;
    }
    for (let i = 0; i < 10; i++) await turn(`Discuss potential rules ${i}.`, 'IDLE');
    const newer = await turn(`${eightTagRequest} valid`, 'AWAITING_USER');
    const confirmed = await page.request.post(`${studio}/confirm`, { headers, data: { runId: newer.runId,
      expectedVersion: newer.version, offerDigest: newer.offer.digest } });
    expect(confirmed.ok(), await confirmed.text()).toBe(true);
    const latest = (await confirmed.json()).conversation;
    expect(latest.before).not.toBeNull();
    expect(latest.messages.some(message => message.id === `${pending.runId}-confirm`)).toBe(false);
    let wrongHistory = true, historyReads = 0;
    await page.route(url => url.pathname.endsWith('/history'), async route => {
      historyReads++;
      const response = await route.fetch();
      const history = await response.json();
      if (wrongHistory) for (const message of history.messages)
        if (message.id === `${pending.runId}-confirm`) message.receipt.offerDigest = newer.offer.digest;
      await route.fulfill({ response, json: history });
    });
    const actions = page.getByRole('region', { name: 'Saved draft' });
    await page.reload();
    await expect(actions.getByText('Version 2', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('The confirmation reply is unavailable');
    const wrongRead = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/history'));
    await read.click();
    await wrongRead;
    await expect(actions.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    wrongHistory = false;
    await read.click();
    await expect(actions.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(historyReads).toBe(2);
    expect(host.db.prepare('SELECT count(*) AS n FROM team_revisions WHERE project_id=?').get(host.team.id).n).toBe(2);
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const width of [1440, 390]) test(`Personal grouped OR agrees in the list and Studio at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, groupedLookupRequest);
    await page.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    const grouped = /When \( \( Priority: high and Exact tag: “stock” \) or An open task titled “Restock checklist”/;
    const listGrouped = '((this task has High priority and this task has the tag “stock”) or this task’s project has an open task titled exactly “Restock checklist”)';
    await expect(saved.getByText(grouped)).toBeVisible();
    await saved.getByRole('button', { name: 'Approve this draft' }).click();
    await expect(saved.getByRole('status')).toHaveText('Approved · Off');
    const back = page.getByRole('button', { name: 'Back to Customizations' });
    await back.click();
    const card = page.getByRole('article', { name: 'Untitled customization' });
    await expect(card.getByText(`Only when ${listGrouped}.`, { exact: false })).toBeVisible();
    await card.getByText('Full behavior and limits', { exact: true }).click();
    await expect(card.getByText(`but only if ${listGrouped}.`, { exact: false })).toBeVisible();
    await card.getByRole('button', { name: /Continue changes/ }).click();
    await expect(saved.getByText(grouped)).toBeVisible();
    await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(saved.getByRole('status')).toHaveText('In use now');
    await back.click();
    await expect(card.getByRole('heading', { name: /What’s in use:/ })).toBeVisible();
    await expect(card.getByText(`Only when ${listGrouped}.`, { exact: false })).toBeVisible();
    expect(host.requests).toHaveLength(1);
  } finally { await host.app.close(); host.db.close(); }
});

for (const suffix of ['wrong expectation', 'no independent lookup witness'])
test(`grouped OR cannot be approved with ${suffix}`, async ({ page }) => {
  const host = await fixture();
  try {
    await enter(page, host, 'TEAM');
    await send(page, `${groupedLookupRequest} (${suffix})`);
    const proposal = page.getByRole('region', { name: 'Current proposal' });
    if (suffix === 'no independent lookup witness') {
      await expect(page.getByText(/Daymark couldn’t prepare a proposal/)).toBeVisible();
      await expect(proposal).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Saved draft' })).toHaveCount(0);
      expect(host.requests).toHaveLength(1);
      expect(host.repairs.map(repair => repair.diagnostics)).toEqual([[{ code: 'OR_WITNESSES_REQUIRED', path: '/hooks/TaskCompleted/cases' }]]);
      expect(host.writes()).toBe(0);
      return;
    }
    await proposal.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/In the isolated example: Create nothing/).first()).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
    expect(host.repairs).toHaveLength(0);
    expect(host.writes()).toBe(0);
  } finally { await page.close(); await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) test(`${scope}: complete creation fields read plainly in the proposal and proof`, async ({ page }, info) => {
  const host = await fixture();
  try {
    await page.setViewportSize(scope === 'TEAM' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
    await enter(page, host, scope);
    await send(page, handoffRequest(scope === 'TEAM'));
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card.getByText(/Create one task in the same project/)).toBeVisible();
    const readable = /Notes:\s*“Check the café queue\.\s+Use the north desk\.”\.\s*Tags: needs review, handoff\.\s*Priority: high\./;
    await expect(card.getByRole('paragraph').filter({ hasText: readable })).toBeVisible();
    await card.getByText('Expected examples · Not checked').click();
    await expect(card.getByText(/Expected:\s*Create “Handoff: Pack samples” in the same project, no due date/)).toContainText(readable);
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    const observed = saved.getByText(/In the isolated example:\s*Create “Handoff: Pack samples” in the same project, no due date/);
    await expect(observed).toContainText(readable);
    if (scope === 'TEAM') await expect(observed).toContainText('linked to the completed task, assigned to Leo');
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toBeEnabled();
    await expect(saved).not.toContainText(/SAME_PROJECT|tagsText|TaskCompleted|sha256:/);
    expect(await saved.evaluate(node => node.scrollWidth <= node.clientWidth + 2)).toBe(true);
    await page.screenshot({ path: info.outputPath('creation-proof.png') });
  } finally { await host.app.close(); host.db.close(); }
});

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390]) {
  test(`${scope} at ${width}: shared Studio exact offer, separate activation and native effect`, async ({ browser }, testInfo) => {
    const lost = scope === 'PERSONAL' && width === 1440;
    const host = await fixture({ lost, loseWrite: true });
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, hasTouch: width === 390 });
    const page = await context.newPage();
    try {
      await enter(page, host, scope);
      await send(page, 'Discuss possibilities.');
      await expect(page.getByText('Reply to Discuss possibilities.')).toBeVisible();
      expect(host.compilations()).toBe(0);
      await send(page, 'Propose a follow-up.');
      const card = page.getByRole('region', { name: 'Current proposal' });
      const studio = page.getByRole('region', { name: 'Customization Studio' });
      await expect(studio.getByRole('button', { name: /^Back to / })).toHaveCount(1);
      const capture = async (name, panel) => {
        for (const element of [studio, panel]) expect(await element.evaluate(node => node.scrollWidth <= node.clientWidth + 2)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
      };
      async function decision(panel, { version = false, status, action } = {}) {
        await expect(panel.getByRole('heading', { name: 'Create “Initial check”', exact: true })).toBeInViewport();
        if (version) await expect(panel.getByText('Version 1', { exact: true })).toBeInViewport();
        if (status) await expect(panel.getByRole('status').filter({ hasText: status })).toBeInViewport();
        if (action) {
          const control = panel.getByRole('button', { name: action, exact: true });
          await expect(control).toBeEnabled();
          await expect(control).toBeInViewport();
          await expect.poll(() => control.evaluate(node => {
            const { left, top, width, height } = node.getBoundingClientRect();
            return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          })).toBe(true);
        }
      }
      await expect(card.getByText('After a task is completed')).toBeVisible();
      await expect(card.getByText(scope === 'TEAM' ? 'Exact title: Dispatch' : 'Exact title: Archive')).toBeVisible();
      await expect(card.getByText(scope === 'TEAM' ? /Assign it to Leo/ : /Leave it unassigned/)).toBeVisible();
      await card.getByText('Expected examples · Not checked').click();
      await expect(card.getByText('Expected: Create nothing.')).toBeVisible();
      expect(host.compilations()).toBe(1);
      expect(host.db.prepare('SELECT (SELECT count(*) FROM extension_revisions)+(SELECT count(*) FROM team_revisions) AS n').get().n).toBe(0);
      await expect(card).not.toContainText(/keir\/3|TaskCompleted|sha256:/);
      await expect(card.getByText('Proposal · Not on', { exact: true })).toBeVisible();
      await decision(card, { action: 'Confirm and check' });
      await capture('proposal', card);
      await card.getByRole('button', { name: 'Confirm and check' }).click();
      if (lost) {
        await expect(page.getByRole('alert')).toContainText('confirmation reply is unavailable');
        await page.getByRole('button', { name: 'Read saved state' }).click();
      }
      const saved = page.getByRole('region', { name: 'Saved draft' });
      await expect(saved.getByText('Checked examples')).toBeVisible();
      await expect(saved.getByRole('status')).toHaveText('Draft · Off');
      await saved.getByText('Checked examples').click();
      await expect(saved.getByText(/In the isolated example: Create nothing/)).toBeVisible();
      await decision(saved, { version: true, status: 'Draft · Off', action: 'Approve this draft' });
      await capture('checked', saved);
      expect(host.compilations()).toBe(2);
      await expect(saved.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
      await saved.getByRole('button', { name: 'Approve this draft' }).click();
      await expect(saved.getByRole('status')).toHaveText('Approved · Off');
      await decision(saved, { version: true, status: 'Approved · Off', action: 'Turn on' });
      await capture('approved', saved);
      await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(saved.getByText('In use now')).toBeVisible();
      const stopName = scope === 'TEAM' ? 'Turn off for new tasks' : 'Turn off';
      await decision(saved, { version: true, status: 'In use now', action: stopName });
      await expect(saved.getByText(/In the isolated example: Create nothing/)).toBeVisible();
      await expect(studio.getByText(/not approved or turned on|not turned on by Confirm/i)).toHaveCount(0);
      await capture('active', saved);

      const api = async (path, body, create = false) => {
        const info = await (await page.request.get(host.origin + '/api/session')).json();
        const response = await page.request.fetch(host.origin + '/api/' + path, { method: body ? 'POST' : 'GET', data: body,
          headers: { 'x-session-context': info.contextToken, origin: host.origin, ...(create && { 'x-task-create-id': randomUUID() }) } });
        expect(response.ok(), await response.text()).toBe(true);
        return response.json();
      };
      const projectId = scope === 'TEAM' ? host.team.id : taskService(host.db).listProjects('maya').find(p => p.mode === 'PERSONAL').id;
      const source = await api('tasks', { projectId, title: scope === 'TEAM' ? 'Dispatch' : 'Archive',
        tags: scope === 'TEAM' ? ['ready'] : ['review'] }, true);
      await api(`tasks/${source.id}/complete`, {});
      const reaction = `tasks/${source.id}/reaction`;
      await expect.poll(async () => (await api(reaction)).outcome?.classification).toBe('UNCERTAIN');
      const before = await api(reaction), count = () => host.db.prepare('SELECT count(*) n FROM tasks').get().n;
      const taskCount = count(), checked = await api(reaction + '/reconcile', {});
      expect(checked.reconciliation.receipt).toEqual(before.receipt);
      expect(checked.outcome).toEqual(before.outcome);
      expect(checked.originalKey).toBe(before.originalKey);
      expect(checked.receipt.effect).toBe('CONFIRMED');
      expect(checked.linked).toBe(scope === 'TEAM');
      const result = await api('tasks/' + checked.receipt.value.id);
      expect(result.title).toBe('Initial check');
      expect(result.parentTaskId ?? null).toBe(scope === 'TEAM' ? source.id : null);
      expect(result.assigneeId ?? null).toBe(scope === 'TEAM' ? 'leo' : null);
      expect(Date.parse(result.dueAt) - Date.parse(host.db.prepare('SELECT completed_at FROM tasks WHERE id=?').get(source.id).completed_at))
        .toBe((scope === 'TEAM' ? 172800 : 3600) * 1000);
      expect((await api(reaction + '?trigger=TaskCreated')).receipt).toBeNull();
      await api(`tasks/${source.id}/complete`, {});
      expect((await api(reaction + '/reconcile', {})).receipt).toEqual(before.receipt);
      expect(host.writes()).toBe(1);
      expect(count()).toBe(taskCount);
      await saved.getByRole('button', { name: stopName, exact: true }).press('Enter');
      const stopConfirmation = scope === 'TEAM' ? 'Confirm stop for new tasks' : 'Confirm turn off';
      await decision(saved, { version: true, status: 'In use now', action: stopConfirmation });
      await capture('stop-confirmation', saved);
      let stops = 0;
      if (scope === 'TEAM' && width === 1440) await page.route('**/capability/deactivations', async route => {
        stops++;
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort();
      });
      await saved.getByRole('button', { name: stopConfirmation, exact: true }).press('Enter');
      if (scope === 'TEAM' && width === 1440) {
        const check = saved.getByRole('button', { name: 'Check saved action', exact: true });
        await expect(check).toBeInViewport();
        await check.click();
        expect(stops).toBe(1);
        await expect(check).toHaveCount(0);
      }
      await expect(saved.getByRole('status').filter({ hasText: 'Approved · Off' })).toBeVisible();
      await decision(saved, { version: true, status: 'Approved · Off', action: 'Turn on' });
      await expect(studio.getByText('The draft was saved and its examples matched.', { exact: true })).toBeVisible();
      await expect(studio.getByText(/Not on yet|not turned on by Confirm/i)).toHaveCount(0);
      await capture('off', saved);
      if (scope === 'TEAM' && width === 390) {
        await saved.getByRole('button', { name: 'Turn on', exact: true }).press('Enter');
        await decision(saved, { version: true, status: 'In use now', action: stopName });
        await saved.getByRole('button', { name: stopName, exact: true }).press('Enter');
        const secondStop = page.waitForResponse(response =>
          response.url() === `${host.origin}/api/projects/${host.team.id}/capability/deactivations` && response.request().method() === 'POST');
        await saved.getByRole('button', { name: stopConfirmation, exact: true }).press('Enter');
        expect((await secondStop).ok()).toBe(true);
        await decision(saved, { version: true, status: 'Approved · Off', action: 'Turn on' });
        await capture('off-after-reactivation', saved);
      }
      if (lost) {
        await saved.getByRole('button', { name: 'Turn on', exact: true }).click();
        await expect(saved.getByRole('status')).toHaveText('In use now');
        await send(page, 'Use the same behavior, but title the new task Queue check.');
        await card.getByRole('button', { name: 'Confirm and check' }).click();
        await expect(page.getByRole('alert')).toContainText('confirmation reply is unavailable');
        await page.getByRole('button', { name: 'Read saved state' }).click();
        await expect(saved.getByRole('heading', { name: 'Create “Queue check”' })).toBeVisible();
        await expect(saved.getByText('Version 2', { exact: true })).toBeVisible();
        const earlier = studio.getByRole('region', { name: 'Earlier version in use' });
        await expect(earlier.getByRole('heading', { name: 'Create “Initial check”' })).toBeVisible();
        await expect(earlier.getByText('Version 1 · In use now')).toBeVisible();
        await earlier.getByRole('button', { name: 'Turn off', exact: true }).click();
        await earlier.getByRole('button', { name: 'Confirm turn off', exact: true }).click();
        await expect(earlier).toHaveCount(0);
        await expect(saved.getByRole('status')).toHaveText('Draft · Off');
      }
      if (width === 1440) {
        const outsider = await browser.newContext();
        try {
          const headers = await signIn(outsider.request, host, 'sam');
          expect((await outsider.request.get(host.origin + '/api/' + reaction, { headers })).status()).toBe(404);
          expect((await outsider.request.post(host.origin + '/api/' + reaction + '/reconcile', { headers, data: {} })).status()).toBe(404);
        } finally { await outsider.close(); }
      }
      await page.screenshot({ path: testInfo.outputPath('activated.png'), fullPage: true });
    } finally { await context.close(); await host.app.close(); host.db.close(); }
  });
}

for (const scope of ['PERSONAL', 'TEAM']) for (const width of [1440, 390])
test(`${scope} at ${width}: shared request progress and Stop settle without replay`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  const host = await fixture();
  let release;
  const commands = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && /^\/api\/shared-studio\/[^/]+\/[^/]+$/.test(pathname))
      commands.push(pathname.split('/').at(-1));
  });
  const work = page.getByRole('group', { name: 'Current request' });
  const stop = work.getByRole('button', { name: 'Stop this request', exact: true });
  async function stopWorking(status, capture) {
    const feedback = work.getByRole('status');
    await expect(feedback).toHaveText(status);
    await expect(feedback).toBeInViewport();
    await expect(stop).toBeInViewport();
    await expect(stop).toBeEnabled();
    const statusBounds = await feedback.boundingBox(), stopBounds = await stop.boundingBox();
    expect(stopBounds.x).toBeGreaterThan(statusBounds.x);
    expect(stopBounds.y).toBeLessThan(statusBounds.y + statusBounds.height);
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`${capture}.png`) });
    const cancelled = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/cancel'));
    await stop.click();
    expect((await cancelled).ok()).toBe(true);
    await expect(stop).toBeDisabled();
    await expect(feedback).toHaveText('Stopping this request…');
    release();
    await expect(stop).toHaveCount(0);
  }
  async function readSettled() {
    const read = page.waitForResponse(response => response.request().method() === 'GET' &&
      /^\/api\/shared-studio\/[^/]+$/.test(new URL(response.url()).pathname));
    await page.getByRole('button', { name: 'Read saved state', exact: true }).click();
    return (await (await read).json()).conversation;
  }
  try {
    await enter(page, host, scope);
    release = host.hold();
    await send(page, 'Propose a follow-up.');
    await expect.poll(host.awaiting).toBe(true);
    await stopWorking('Working on your request…', 'proposing');
    await expect(page.getByText('Authoring stopped. Check saved state; a draft may already have been saved.', { exact: true })).toBeVisible();
    expect(await readSettled()).toMatchObject({ status: 'CANCELLED', offer: null, confirmation: null });
    expect(commands).toEqual(['turn', 'cancel']);

    await send(page, 'Propose a follow-up.');
    const confirm = page.getByRole('button', { name: 'Confirm and check' });
    await expect(confirm).toBeVisible();
    release = host.hold();
    await confirm.click();
    await expect.poll(host.awaiting).toBe(true);
    await stopWorking('Saving and checking the confirmed offer…', 'checking');
    await expect(page.getByRole('status').filter({ hasText: 'No draft was saved.' })).toBeVisible();
    expect(await readSettled()).toMatchObject({ offer: null, confirmation: { status: 'UNSAVED' } });
    await expect(page.getByRole('status').filter({ hasText: 'No draft was saved.' })).toBeVisible();
    await expect(confirm).toHaveCount(0);
    expect(commands).toEqual(['turn', 'cancel', 'turn', 'confirm', 'cancel']);
    expect(host.requests).toHaveLength(2);
    expect(host.compilations()).toBe(3);
    expect(host.writes()).toBe(0);
    expect(host.db.prepare('SELECT (SELECT count(*) FROM extension_revisions)+(SELECT count(*) FROM team_revisions) AS n').get().n).toBe(0);
  } finally { release?.(); await page.close(); await host.app.close(); host.db.close(); }
});

test('older messages keep their anchor and typed offer facts support a scoped edit', async ({ page }) => {
  const host = await fixture();
  try {
    await enter(page, host, 'TEAM');
    await send(page, 'Propose a follow-up.');
    await expect(page.getByRole('button', { name: 'Confirm and check' })).toBeVisible();
    const old = JSON.parse(host.db.prepare("SELECT view FROM authoring_conversations WHERE json_extract(state,'$.targetKey')=?").get('TEAM:' + host.team.id).view).proposal;
    const seen = await (await page.request.get(host.origin + '/api/session')).json();
    const path = `${host.origin}/api/shared-studio/${encodeURIComponent('TEAM:' + host.team.id)}`;
    const headers = { 'x-session-context': seen.contextToken, origin: host.origin };
    const first = (await (await page.request.get(path, { headers })).json()).conversation;
    expect(first.offer.digest).toMatch(/^sha256:/);
    expect(old.offer.bindings.TaskCompleted).toContain('Initial check');
    for (let i = 1; i <= 11; i++) {
      await send(page, `Discussion ${i}`);
      await expect(page.getByText(`Reply to Discussion ${i}`, { exact: true })).toBeAttached();
    }
    await page.getByRole('button', { name: 'Back to Customizations', exact: true }).click();
    await page.getByRole('button', { name: /^(Open Studio|New customization)$/ }).click();
    const view = page.getByLabel('Studio conversation');
    await expect(view).toBeVisible();
    await view.evaluate(node => { node.scrollTop = 0; });
    const initial = view.locator('article').first();
    const sequence = await initial.getAttribute('data-sequence');
    const offset = () => view.locator(`[data-sequence="${sequence}"]`).evaluate(node => node.getBoundingClientRect().top - node.parentElement.getBoundingClientRect().top);
    const earlier = await offset();
    await page.getByRole('button', { name: 'Load earlier messages' }).click();
    await expect(view.getByText('Propose a follow-up.', { exact: true })).toBeAttached();
    expect(Math.abs((await offset()) - earlier)).toBeLessThan(4);
    await expect(view.getByText('Proposal from this turn')).toBeAttached();
    await expect(view.getByRole('button', { name: 'Confirm and check' })).toHaveCount(0);
    expect((await page.request.post(path + '/confirm', { headers, data: {
      runId: first.runId, expectedVersion: first.version, offerDigest: first.offer.digest,
    } })).status()).toBe(409);
    await send(page, 'Use the same behavior, but title the new task Queue check.');
    await expect(view.getByRole('region', { name: 'Current proposal' }).getByText('Create one task in the same project with “Queue check” as its title.')).toBeAttached();
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
    await page.getByRole('button', { name: 'Jump to latest' }).click();
    await expect(view.getByRole('region', { name: 'Current proposal' })).toBeInViewport();
    expect(host.requests.at(-1).currentContext.priorOffer.stages[0].title.value).toBe('Initial check');
    expect(host.db.prepare('SELECT count(*) n FROM team_revisions').get().n).toBe(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('default Studio enforces current Team admin and scope', async ({ request }) => {
  const host = await fixture();
  try {
    const target = host.origin + '/api/shared-studio/TEAM:' + host.team.id;
    expect((await request.get(target)).status()).toBe(401);
    const headers = await signIn(request, host, 'leo');
    expect((await request.get(target, { headers })).status()).toBe(403);
    expect((await request.get(host.origin + '/api/shared-studio/PERSONAL:' + host.team.id, { headers })).status()).toBe(404);
    const admin = await signIn(request, host, 'maya');
    expect((await request.get(target, { headers: admin })).status()).toBe(200);
  } finally { await host.app.close(); host.db.close(); }
});

test('ordinary HTTP completion with the provider off keeps legacy pins and readers', async ({ request, page }) => {
  const host = await fixture({ providerOff: true });
  try {
      await enter(page, host, 'PERSONAL');
      await expect(page.getByRole('button', { name: 'Configure', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: 'Back to Customizations', exact: true }).click();
       await expect(page.getByText('Earlier Personal rule options', { exact: true })).toHaveCount(0);
       const earlier = admitTaskDraft(host.db, createLifecycle(host.db), { name: 'Earlier Personal draft' });
       await page.goto(`${host.origin}/#customization=${earlier.extensionId}`);
       await expect(page.getByRole('heading', { name: 'Earlier Personal draft', exact: true })).toBeVisible();
      const headers = await signIn(request, host, 'maya');
      const personalId = taskService(host.db).listProjects('maya').find(item => item.mode === 'PERSONAL').id;
      const legacy = seedTaskEffectBinding(host.db);
      host.db.prepare("UPDATE extension_selections SET revision_id=?,binding_pins=?,generation=1 WHERE owner_id='maya' AND hook_id='TaskCompleted'")
        .run(legacy.revisionId, JSON.stringify(legacy.pins));
      installTeamRevision(host.db, 'maya', host.team.id, 'legacy-policy', { TaskCreated: null, TaskBeforeComplete: null });
      teamProjectService(host.db).setSelection('maya', host.team.id, 'legacy-policy');
      for (const projectId of [personalId, host.team.id]) {
        const created = await request.post(host.origin + '/api/tasks', { headers: { ...headers, 'x-task-create-id': randomUUID() },
          data: { projectId, title: 'Ordinary task' } });
        expect(created.status(), await created.text()).toBe(201);
        const task = await created.json(), path = `${host.origin}/api/tasks/${task.id}`;
        const completed = await request.post(path + '/complete', { headers, data: {} });
        expect(completed.ok(), await completed.text()).toBe(true);
        expect((await completed.json()).status).toBe('completed');
        if (projectId === personalId) {
          const saved = await (await request.get(path + '/reaction', { headers })).json();
          expect(saved.workflow).toBe(true);
          expect(saved.linked).toBeUndefined();
          const checked = await request.post(path + '/reaction/reconcile', { headers, data: {} });
          expect(checked.ok(), await checked.text()).toBe(true);
          expect((await checked.json()).reconciliation.observedAt).toBeTruthy();
        } else {
          expect((await (await request.get(path + '/reaction', { headers })).json()).state).toBe('NO_BINDING');
          const checked = await request.post(path + '/reaction/reconcile?trigger=TaskCreated', { headers, data: {} });
          expect(checked.ok(), await checked.text()).toBe(true);
          expect((await checked.json()).revisionId).toBe('legacy-policy');
        }
      }
      expect(host.db.prepare('SELECT count(*) n FROM shared_completion_events').get().n).toBe(0);
      expect(host.requests).toHaveLength(0);
  } finally { await host.app.close(); host.db.close(); }
});

test('a stale Confirm is a known rejection; due evidence preserves fractional differences', async ({ page }) => {
  const host = await fixture({ dueMismatch: true });
  try {
    await enter(page, host, 'PERSONAL');
    await send(page, 'Propose a follow-up.');
    const card = page.getByRole('region', { name: 'Current proposal' });
    await expect(card).toBeVisible();
    const target = host.db.prepare(`SELECT json_extract(state,'$.targetKey') target FROM authoring_conversations
      WHERE json_extract(state,'$.targetKey') IS NOT NULL`).get().target;
    const headers = { 'x-session-context': (await (await page.request.get(host.origin + '/api/session')).json()).contextToken };
    host.db.prepare("UPDATE extension_selections SET generation=generation+1 WHERE owner_id='maya' AND hook_id='TaskCompleted'").run();
    const stale = await (await page.request.get(host.origin + '/api/shared-studio/' + encodeURIComponent(target), { headers })).json();
    expect(stale.conversation).toMatchObject({ offer: null, canConfirm: false, offerStale: true });
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    await expect(page.getByRole('alert')).toHaveText('This offer has changed. Nothing was saved by this confirmation.');
    await expect(card).toHaveCount(0);
    expect(host.compilations()).toBe(1);
    await send(page, 'Propose a follow-up.');
    await card.getByText('Expected examples · Not checked').click();
    await expect(card.getByText(/Expected: .*17:00:00\.418 UTC/)).toBeVisible();
    await card.getByRole('button', { name: 'Confirm and check' }).click();
    const saved = page.getByRole('region', { name: 'Saved draft' });
    await saved.getByText('Checked examples').click();
    await expect(saved.getByText(/Expected: .*17:00:00\.418 UTC/)).toBeVisible();
    await expect(saved.getByText(/In the isolated example: .*17:00:00\.417 UTC/)).toBeVisible();
    await expect(saved.getByRole('button', { name: 'Approve this draft' })).toHaveCount(0);
  } finally { await host.app.close(); host.db.close(); }
});
