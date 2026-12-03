import { COMPLETION_GATE_CHECK, CREATED_CHECK, GUARD_CHECK, sharedHost, TAG_CHECK } from '../../src/shared-completion-contract.mjs';
import { studioOffer, teamGateOffer } from './shared-task-bundle.mjs';

export const tideGaugeTitle = 'Inspect the tide gauge';
export const tideGaugeChild = 'Verify the tide gauge reading';
export const seaTrialTags = ['sea-trial'];
export const tideGaugeHold = 'Finish the linked check before completing this task.';
export const tideGaugeRequest = 'When the task title is exactly Inspect the tide gauge, add a linked verification for Leo, and keep the parent open while that verification is open.';
export const tideGaugeRevision = 'Require the sea-trial tag as well. Keep the exact title, reviewer and completion rule.';

export function tideGaugeOffer(project, revised, business = false) {
  const models = Object.fromEntries(Object.entries({ TaskBeforeComplete: COMPLETION_GATE_CHECK, TaskCreated: CREATED_CHECK,
    TaskBeforeCreate: GUARD_CHECK, TaskCompleted: TAG_CHECK }).map(([hook, harness]) => {
    const { dcmBytes, pins } = sharedHost('TEAM', harness);
    return [hook, { ...JSON.parse(dcmBytes), fingerprint: pins.modelDigest }];
  }));
  const candidate = teamGateOffer(project, models, true);
  const producer = JSON.parse(candidate.bindings.TaskCreated);
  producer.steps.find(step => step.id === 'matches').let.cel =
    `source.title == ${JSON.stringify(tideGaugeTitle)}${revised ? ' && "sea-trial" in source.tags' : ''}`;
  producer.steps.at(-1).args.title.literal = tideGaugeChild;
  candidate.bindings.TaskCreated = JSON.stringify(producer);
  const base = candidate.cases.TaskCreated[0];
  const effect = { ...base.expect, title: tideGaugeChild };
  candidate.cases.TaskCreated = [
    { ...base, id: 'match', title: tideGaugeTitle, tags: seaTrialTags, expect: effect },
    { ...base, id: 'case-miss', title: tideGaugeTitle.toLowerCase(), tags: seaTrialTags, expect: null },
    { ...base, id: 'tag-comparison', title: tideGaugeTitle, tags: [], expect: revised ? null : effect },
  ];
  const gateProgram = JSON.parse(candidate.bindings.TaskBeforeComplete);
  gateProgram.steps.find(step => step.id === 'hold').let.cel = 'checkTask.status == "OPEN"';
  candidate.bindings.TaskBeforeComplete = JSON.stringify(gateProgram);
  const gate = candidate.cases.TaskBeforeComplete[0];
  candidate.cases.TaskBeforeComplete = ['OPEN', 'COMPLETED', 'MISSING'].map(linkedStatus => ({
    ...gate, id: linkedStatus.toLowerCase(), title: tideGaugeTitle, priority: 'normal', tags: seaTrialTags, linkedStatus,
    expect: linkedStatus === 'OPEN' ? { decision: 'DENY', message: tideGaugeHold } : { decision: 'ALLOW', message: '' },
  }));
  const actors = [{ id: 'admin', userId: 'maya' }, { id: 'creator', userId: 'sam' }, { id: 'reviewer', userId: 'leo' }];
  const complete = (ref, actor, denied = false) => ({ op: 'complete', ref, actor,
    expect: denied ? { decision: 'DENY', status: 'open', statusCode: 422, message: tideGaugeHold }
      : { decision: 'ALLOW', status: 'completed', statusCode: 200, message: null } });
  const scenario = (id, name, title, tags, linked) => ({
    id, name, actors, actions: [
      { op: 'create', actor: 'creator', ref: 'inspection', title, tags, priority: 'normal', notes: '', dueAt: null,
        occurredAt: base.occurredAt, expect: { status: 'open', statusCode: null, message: null } },
      { op: 'dispatch', ref: 'inspection', hook: 'TaskCreated', expect: {
        outcome: 'COMPLETED', children: linked ? 1 : 0, receipt: linked ? 'CONFIRMED' : 'NONE',
        reportStatus: linked ? 'CREATED' : 'NO_OP', childTitle: linked ? tideGaugeChild : null, childAssigneeId: linked ? 'leo' : null, changed: null,
      } },
      ...(linked ? [complete('inspection', 'admin', true), complete('inspection.child', 'reviewer')] : []),
      complete('inspection', 'admin'),
    ],
  });
  const cleanupTitle = 'File the verified tide gauge reading';
  const cleanup = { title: cleanupTitle, linked: false, assigneeId: null, notes: '', priority: 'normal', tags: [], dueAt: null };
  if (business) {
    const hook = 'TaskCompleted', { domain, fingerprint } = models[hook];
    candidate.bindings[hook] = JSON.stringify({ language: 'keir/3', entrypoint: hook, domain: { ...domain, fingerprint }, name: 'file-tide-gauge-reading',
      steps: [
        { id: 'task', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
        { id: 'applies', let: { cel: `task.title == ${JSON.stringify(tideGaugeTitle)}` } },
        { id: 'followup', call: 'tasks.create', when: 'applies', args: { projectId: { cel: 'task.projectId' }, title: { literal: cleanupTitle } } },
      ],
      return: { record: { status: { cel: 'applies ? "CREATED" : "NO_OP"' } } } });
    candidate.cases[hook] = [tideGaugeTitle, tideGaugeTitle.toLowerCase()].map((title, i) => ({ ...base,
      id: `cleanup-${i}`, title, expect: i ? null : { ...cleanup, project: 'SAME_PROJECT' } }));
  }
  const cases = [
    scenario('exact', 'Exact title with sea-trial tag', tideGaugeTitle, seaTrialTags, true),
    scenario('case-miss', 'Case-sensitive near miss', tideGaugeTitle.toLowerCase(), seaTrialTags, false),
    scenario('tag-comparison', 'Exact title without sea-trial tag', tideGaugeTitle, [], !revised),
  ];
  return {
    ...studioOffer(candidate),
    orderedSequence: business ? cases.map(c => ({ ...c, actions: c.actions.flatMap((action, i) => {
      const { expect, ...input } = action;
      if (action.op === 'dispatch') return [];
      if (action.op === 'create') {
        const creates = c.actions[i + 1].expect.children === 1;
        return [{ ...input, expect: { result: 'saved', message: null }, effect: creates
          ? { kind: 'create', title: tideGaugeChild, linked: true, assigneeId: 'leo', notes: effect.notes,
            priority: effect.priority, tags: effect.tags, dueAt: effect.dueAt } : { kind: 'none' } }];
      }
      return [{ ...input, expect: { result: expect.decision === 'ALLOW' ? 'completed' : 'denied', message: expect.message },
        effect: i === c.actions.length - 1 && c.id !== 'case-miss' ? { kind: 'create', ...cleanup } : { kind: 'none' } }];
    }) })) : cases,
  };
}
