import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createApp } from '../../src/app.mjs';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { createCompiler } from '../../src/compiler.mjs';
import { openData, taskService } from '../../src/data.mjs';
import { teamProjectService } from '../../src/team-native.mjs';
import { candidateArgs, requestTool } from './candidate-wire.mjs';
import { preparingPacket } from './scoped-studio.mjs';

export const followUpRequest = 'Propose a follow-up.', editRequest = 'Use the same behavior, but title the new task Queue check.';
export const otherRequest = 'Propose a stock count.', invalidRequest = 'Propose something this app does not declare.';
export const scopeQuestion = 'Could the same gate also cover existing tasks?', interruptedRequest = 'Will newly added matching tasks get their own review?';
const titles = { [followUpRequest]: 'Initial check', [editRequest]: 'Queue check', [otherRequest]: 'Count remaining stock', [invalidRequest]: 'Never saved' };
const hook = 'TaskCompleted', cel = value => ({ cel: value });

// One completed-task rule for the published Daymark model, with independent expected results.
export function followUpCandidate({ snapshot, base, entries, isolation }, title, { expectedTitle = title, declared = true } = {}) {
  const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, hook));
  const source = { language: 'keir/3', name: 'follow-up', entrypoint: hook, domain: { ...domain, fingerprint: model.digest },
    steps: [{ id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
      { id: 'matches', let: cel('"ready" in source.tags') },
      { id: 'followup', call: 'tasks.create', when: 'matches', args: { projectId: cel('source.projectId'), title: { literal: title } } }],
    return: { record: { status: cel('matches ? "CREATED" : "NO_OP"') } } };
  const declaredFacts = step => new Set(isolation.operations.find(item => item.id === (step === 'Save' ? 'tasks.save' : 'tasks.complete')).observation.required);
  const team = declaredFacts('Save').has('statusCode');
  const quiet = { statusCode: 201, status: 'OPEN', priority: 'normal', dueAt: '', message: '', effect: 'NONE', createdTitle: '', linked: false, createdDetails: {} };
  const cases = [['Ready', ['ready']], ['Other', ['later']]].map(([id, tags]) => ({ id, initial: {},
    actions: [{ id: 'Save', operation: 'tasks.save', args: { title: id, notes: '', priority: 'normal', tags, dueAt: null } },
      { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
    expected: [{ step: 'Save', facts: { ...quiet, tags } }, { step: 'Complete', facts: { ...quiet, tags, statusCode: 200, status: 'COMPLETED',
      ...(id === 'Ready' && { effect: 'CREATED', createdTitle: expectedTitle, createdDetails: { notes: '', priority: 'normal', tags: [], dueAt: '', ...(team && { assigneeId: '' }) } }) } }]
      .map(row => ({ ...row, facts: Object.fromEntries(Object.entries(row.facts).filter(([name]) => declaredFacts(row.step).has(name))) })) }));
  return { snapshot, base, agreement: { outcomes: [`Create “${title}” after a ready task is completed.`], exclusions: ['Other tasks are unchanged.'] },
    programs: [{ entrypoint: hook, model: declared ? model.digest : `sha256:${'0'.repeat(64)}`, source: JSON.stringify(source) }], cases };
}
// The same follow-up when either tag, or only both tags, are present.
export const tagged = (operator, { complete = false } = {}) => context => {
  const candidate = followUpCandidate(context, 'Send thank-you note'), [program] = candidate.programs, source = JSON.parse(program.source);
  source.steps[1].let = { cel: `"client" in source.tags ${operator} "due-soon" in source.tags` };
  const both = operator === '&&', [ready, other] = candidate.cases;
  const retag = (example, tags) => JSON.parse(JSON.stringify(example).replaceAll(/\["(ready|later)"\]/g, JSON.stringify(tags)));
  const cases = complete
    ? [['Ready', ['client'], !both], ['DueSoon', ['due-soon'], !both], ['Both', ['client', 'due-soon'], true], ['Other', ['later'], false]]
      .map(([id, tags, matches]) => {
        const example = retag(matches ? ready : other, tags);
        example.actions[0].args.title = id;
        return { ...example, id };
      })
    : [retag(ready, both ? ['client', 'due-soon'] : ['client']), retag(other, both ? ['client'] : ['later'])];
  return { ...candidate, programs: [{ ...program, source: JSON.stringify(source) }], cases };
};

const program = ({ entries }, entrypoint, steps, record) => {
  const { domain, model } = entries.find(entry => Object.hasOwn(entry.entrypoints, entrypoint));
  return { entrypoint, model: model.digest, source: JSON.stringify({ language: 'keir/3', entrypoint, name: 'scripted-rule',
    domain: { ...domain, fingerprint: model.digest }, steps, return: { record } }) };
};
const taskArgs = (title, tags) => ({ title, notes: '', priority: 'normal', tags, dueAt: null });
// A Team rule that adds a linked review and holds the original task until that review is done.
// With an assignee, its example also adds a second task halfway, as a revision would.
export function linkedReviewCandidate(context, { title = 'Check intake', assignee, extraTask = Boolean(assignee) } = {}) {
  const { snapshot, base } = context;
  const relationship = context.semantics?.relationships?.findIndex(({ from, to }) =>
    from === 'tasks.create.parentTaskId' && to === 'tasks.linkedTask.status');
  const links = relationship >= 0 ? [{ outcome: 1, mode: 'linked', hooks: ['TaskCreated', 'TaskBeforeComplete'],
    links: [{ relationship, from: { hook: 'TaskCreated', step: 'make' }, to: { hook: 'TaskBeforeComplete', step: 'linked' }, example: 'Order' }] }] : undefined;
  const quiet = { status: 'OPEN', statusCode: 201, priority: 'normal', tags: [], dueAt: '', effect: 'NONE', createdTitle: '', createdDetails: {}, linked: false, message: '' };
  const saved = step => ({ step, facts: { ...quiet, effect: 'CREATED', linked: true, createdTitle: title,
    createdDetails: { notes: '', tags: [], priority: 'normal', dueAt: '', assigneeId: assignee ?? '' } } });
  return { snapshot, base, agreement: { outcomes: [`Add “${title}” to each new task and hold the task until it is done.`], exclusions: [],
    ...(links && { dependencies: links }) },
    programs: [program(context, 'TaskCreated', [{ id: 'task', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
      { id: 'make', call: 'tasks.create', args: { projectId: cel('task.projectId'), parentTaskId: cel('input.taskId'), title: { literal: title }, ...(assignee && { assigneeId: { literal: assignee, type: 'UserId' } }) } }], { status: { literal: 'CREATED' } }),
    program(context, 'TaskBeforeComplete', [{ id: 'linked', call: 'tasks.linkedTask', args: { parentTaskId: cel('input.taskId'), originEventId: cel('input.creationEventId') } }],
      { decision: cel('linked.status == "COMPLETED" ? "ALLOW" : "DENY"'), message: cel('linked.status == "COMPLETED" ? "" : "Finish the linked review first."') })],
    cases: [{ id: 'Order', initial: {}, actions: [{ id: 'Save', operation: 'tasks.save', args: taskArgs('Intake', []) },
       { id: 'Blocked', operation: 'tasks.complete', args: { savedStep: 'Save' } }, ...(extraTask ? [{ id: 'Another', operation: 'tasks.save', args: taskArgs('Second', []) }] : []), { id: 'Child', operation: 'tasks.complete', args: { savedStep: 'Save.child' } },
      { id: 'Done', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
    expected: [saved('Save'),
       { step: 'Blocked', facts: { ...quiet, statusCode: 422, message: 'Finish the linked review first.' } }, ...(extraTask ? [saved('Another')] : []),
      ...['Child', 'Done'].map(step => ({ step, facts: { ...quiet, status: 'COMPLETED', statusCode: 200 } }))] }] };
}
// A Personal rule on two task events.
export function twoEventCandidate(context) {
  const { snapshot, base } = context, hooks = ['TaskCreated', 'TaskCompleted'], tag = { TaskCreated: 'seen', TaskCompleted: 'finished' };
  const quiet = { priority: 'normal', dueAt: '', createdTitle: '', createdDetails: {} };
  return { snapshot, base, agreement: { outcomes: ['Tag ready tasks when they are added and finished.'], exclusions: ['Other tasks are unchanged.'] },
    programs: hooks.map(entrypoint => program(context, entrypoint, [{ id: 'source', call: 'tasks.get', args: { taskId: cel('input.taskId') } },
      { id: 'matches', let: cel('"ready" in source.tags') },
      { id: 'mark', call: 'tasks.update', when: 'matches', args: { addTag: { literal: tag[entrypoint] } } }], { status: cel('matches ? "UPDATED" : "NO_OP"') })),
    cases: [['Ready', ['ready'], 'UPDATED'], ['Other', ['later'], 'NONE']].map(([id, tags, effect]) => ({ id, initial: {},
      actions: [{ id: 'Save', operation: 'tasks.save', args: taskArgs(id, tags) }, { id: 'Complete', operation: 'tasks.complete', args: { savedStep: 'Save' } }],
      expected: [{ step: 'Save', facts: { ...quiet, effect, status: 'OPEN', tags: effect === 'NONE' ? tags : [...tags, 'seen'] } },
        { step: 'Complete', facts: { ...quiet, effect, status: 'COMPLETED', tags: effect === 'NONE' ? tags : [...tags, 'seen', 'finished'] } }] })) };
}

// The app, compiler, checks and database are real. Only the assistant's replies are scripted.
export async function sharedStudioHost({ lost = false, loseWrite = false, providerOff = false, wrongExpectation = false, preparation = preparingPacket, proposals = {}, replies = {}, repairReplies = {}, semantics } = {}) {
  const db = openData(':memory:'), team = taskService(db).createProject('maya', { name: 'Fulfillment Team', mode: 'TEAM' });
  teamProjectService(db).addMember('maya', team.id, { userId: 'leo' });
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`, compiler = createCompiler(), requests = [];
  let compilations = 0, writes = 0, hold, holdReply, awaiting = false;
  const app = await createApp({ db, origin, staticRoot: process.env.DAYMARK_TEST_STATIC_ROOT, semantics,
    sharedCompletionWriteReply(receipt) {
      writes++;
      if (loseWrite) throw new Error('Synthetic lost native write reply');
      return receipt;
    },
    compiler: { async compile(source, options) {
      compilations++;
      if (hold) { const release = hold; hold = null; awaiting = true; await release; }
      return compiler.compile(source, options);
    }, compileBatch: compiler.compileBatch },
    authoring: { preparation,
      config: readAuthoringConfig(providerOff ? {} : { KEIR_AI_PROVIDER: 'openai', KEIR_AI_MODEL: 'gpt-5.6-terra', KEIR_AI_MAX_USD: '50', OPENAI_API_KEY: 'offline-fixture' }),
      checkpointFault({ phase }) { if (phase === 'SHARED_CONFIRM' && (typeof lost === 'function' ? lost() : lost)) throw new Error('Synthetic lost response'); },
      async fetchImpl(_, { body }) {
        const request = JSON.parse(body), user = JSON.parse(request.input.find(item => item.role === 'user').content), text = user.currentUserMessage;
        requests.push(user);
        if (holdReply) { const release = holdReply; holdReply = null; await release; }
        if (text === interruptedRequest) return new Response(new ReadableStream({ pull(controller) { controller.error(new Error('Synthetic interrupted reply')); } }),
          { headers: { 'content-type': 'application/json' } });
         const call = (name, args) => {
          if (name === 'prepare_candidate' && requestTool(request)?.parameters.required.includes('change')) {
            const { kind, id } = user.currentContext.editSource;
            args.change = { kind, id, quote: text, change: `Update the described behavior: ${text}`,
              includeProjects: [], excludeProjects: [], changeDefaults: false };
          }
           return { type: 'function_call', call_id: randomUUID(), name, arguments: JSON.stringify(args) };
         };
         const prepare = candidate => call('prepare_candidate', preparation === preparingPacket
           ? { candidate: JSON.stringify(candidate) } : candidateArgs(candidate, requestTool(request)));
          const repairReply = (user.renewedContext || request.input.some(item => item.type === 'function_call_output')) && repairReplies[text];
          const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
          const output = repairReply ? say(repairReply)
            : text === scopeQuestion ? call('ask_clarification', { question: 'Which tasks should this cover?' })
           : proposals[text] ? prepare(proposals[text](user.currentContext))
           : Object.hasOwn(titles, text) ? prepare(followUpCandidate(user.currentContext, titles[text],
             { declared: text !== invalidRequest, ...(wrongExpectation && { expectedTitle: 'A different title' }) }))
            : say(replies[text] ?? `Reply to ${text}`);
        return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [output] });
      } } });
  await app.listen({ host: '127.0.0.1', port });
  return { db, app, origin, team, requests, compilations: () => compilations, writes: () => writes, awaiting: () => awaiting,
    holdReply: () => { let resolve; holdReply = new Promise(done => { resolve = done; }); return resolve; },
    hold: () => { let resolve; awaiting = false; hold = new Promise(done => { resolve = done; }); return resolve; } };
}
