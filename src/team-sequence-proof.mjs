import { digest, json } from './extension-catalog.mjs';
import { normalizeTeamCases } from './team-simulation.mjs';
import { verifiedUpdate } from './shared-completion.mjs';

export const TEAM_SEQUENCE_CHECK = 'daymark.shared-task-bundle-check/9';
export const createsOwnChild = description => description?.coverage === 'complete'
  && description.action?.capability === 'tasks.create' && description.action.fields.parentTaskId?.kind === 'triggeringTask';

export function teamSequencePlan(input, hookChecks, hooks) {
  if (!input || Object.keys(input).length !== 2 || !hookChecks.includes(input.hookCheck)) return null;
  let cases;
  try { cases = normalizeTeamCases(input.cases, { authored: true, sequence: true }); }
  catch { return null; }
  let linkedWitness = false;
  for (const c of cases) {
    const absent = new Set(), dispatched = new Set(), completed = new Set(), completionRuns = new Set();
    const links = new Map();
    for (const action of c.actions) {
      if (action.op === 'create') {
        if (action.expect.status === 'open') continue;
        if (!hooks.TaskBeforeCreate || action.expect.status !== 'not-created' || action.expect.statusCode === undefined) return null;
        absent.add(action.ref);
      } else if (action.op === 'dispatch') {
        const after = action.hook === 'TaskCompleted', runs = after ? completionRuns : dispatched;
        const status = action.expect.reportStatus;
        const update = status === 'UPDATED' || status === 'UNCHANGED';
        if (absent.has(action.ref) || runs.has(action.ref) || after && (!hooks.TaskCompleted || !completed.has(action.ref))
            || !['CREATED', 'NO_OP', ...(after ? ['UPDATED', 'UNCHANGED'] : [])].includes(status)
            || action.expect.outcome !== 'COMPLETED' || action.expect.children !== (status === 'CREATED' ? 1 : 0)
            || action.expect.receipt !== (status === 'NO_OP' ? 'NONE' : 'CONFIRMED')
            || Object.hasOwn(action.expect, 'changed') !== update) return null;
        runs.add(action.ref);
        if (!after && status === 'CREATED') links.set(action.ref, 'open');
      } else {
        const parent = rootRef(action.ref), child = parent !== action.ref, link = links.get(parent);
        const { status, statusCode } = action.expect;
        if (absent.has(parent) || completed.has(action.ref) || status !== (statusCode === 200 ? 'completed' : 'open')
            || child && !link) return null;
        if (!child && statusCode === 422 && link === 'open') links.set(parent, 'blocked');
        if (statusCode === 200) {
          completed.add(action.ref);
          if (child) links.set(parent, link === 'blocked' ? 'resolved' : 'completed');
          else if (link === 'resolved') linkedWitness = true;
        }
      }
    }
    if (hooks.TaskCompleted && [...completed].some(ref => ref === rootRef(ref) && !completionRuns.has(ref))) return null;
  }
  if (!linkedWitness) return null;
  return { hookCheck: input.hookCheck, cases };
}

export const rootRef = ref => ref.replace(/\.child$/, '');
function id(bundle, revision, scenario, kind, ref) {
  return digest(json([bundle.executableIdentity, revision, scenario, kind, ref])).slice(7, 39);
}

export function sequenceRoot(bundle, revision, scenario, ref) {
  const alias = rootRef(ref);
  return { parentId: id(bundle, revision, scenario, 'task', alias), eventId: id(bundle, revision, scenario, 'event', alias),
    originalKey: id(bundle, revision, scenario, 'key', alias), rootOperationId: id(bundle, revision, scenario, 'creation', alias) };
}

export function sequenceRow(bundle, revision, scenario, index, actor, targetId, receipt, observed) {
  const { op, ref, hook } = scenario.actions[index];
  const origin = sequenceRoot(bundle, revision, scenario.id, ref);
  const artifactDigest = op === 'create' ? bundle.manifest.hooks.TaskBeforeCreate?.artifactDigest ?? null
    : op === 'dispatch' ? bundle.manifest.hooks[scenario.actions[index].hook ?? 'TaskCreated']?.artifactDigest ?? null
    : op === 'complete' && ref === rootRef(ref) ? bundle.manifest.hooks.TaskBeforeComplete.artifactDigest : null;
  const event = hook === 'TaskCompleted' ? sequenceCompletion(bundle, revision, scenario.id, ref) : null;
  return { scenario: scenario.id, index, operationId: id(bundle, revision, scenario.id, 'action', index),
    op, ref, actor, artifactDigest, ...origin, ...(event && { dispatchEvent: event }), targetId, receipt, observed };
}

export function sequenceCompletion(bundle, revision, scenario, ref) {
  return { eventId: id(bundle, revision, scenario, 'completed-event', ref),
    originalKey: id(bundle, revision, scenario, 'completed-key', ref) };
}

export function sequenceEffect(bundle, revision, scenario, eventId) {
  return id(bundle, revision, scenario, 'effect', eventId);
}

export function sequenceUpdateChanged(receipt) {
  const { before, after } = receipt.observation.updated;
  return json(before) !== json(after);
}

function verifyReceipt(bundle, revision, scenario, origin, receipt, observed, completion) {
  const child = receipt?.result?.value?.id;
  const update = ['UPDATED', 'UNCHANGED'].includes(observed.reportStatus);
  if (child !== (update ? origin.parentId : sequenceEffect(bundle, revision, scenario, origin.eventId))
      || receipt.capability !== (update ? 'tasks.update' : 'tasks.create')
      || !completion && receipt.effect !== 'CONFIRMED' || receipt.result.kind !== 'SUCCESS' || receipt.result.effect !== 'CONFIRMED'
      || receipt.eventId !== origin.eventId || receipt.originalKey !== origin.originalKey
      || receipt.projectId !== bundle.manifest.subject || !completion && receipt.parentTaskId !== origin.parentId) return false;
  try {
    const args = JSON.parse(receipt.payload);
    return json(args) === receipt.payload && (update ? verifiedUpdate({
      id: origin.eventId, original_key: origin.originalKey, project_id: bundle.manifest.subject,
      source_id: origin.parentId, created_task_id: null, state: 'FINISHED',
    }, receipt, bundle.manifest.hooks.TaskCompleted.definitionId) && sequenceUpdateChanged(receipt) === observed.changed
      : args.projectId === receipt.projectId && (args.parentTaskId ?? null) === receipt.parentTaskId
      && (receipt.parentTaskId === null ? completion : receipt.parentTaskId === origin.parentId))
      && (observed.childTitle === undefined || args.title === observed.childTitle)
      && (observed.childAssigneeId === undefined || (args.assigneeId ?? '') === observed.childAssigneeId);
  } catch { return false; }
}

export function teamSequenceMatches(bundle, revision, evidence) {
  if (!bundle.sequence || !evidence || evidence.revisionId !== revision || evidence.executableIdentity !== bundle.executableIdentity
      || evidence.sequenceDigest !== bundle.manifest.sequenceDigest || !Array.isArray(evidence.rows)) return false;
  const roots = new Set(bundle.sequence.cases.flatMap(c => c.actions.filter(a => a.op === 'create')
    .map(a => sequenceRoot(bundle, revision, c.id, a.ref).parentId)));
  const children = new Set();
  let cursor = 0;
  for (const scenario of bundle.sequence.cases) {
    const receipts = new Map(), creators = new Map(), completers = new Map();
    const actors = new Map(scenario.actors.map(a => [a.id, a.userId]));
    for (const [index, action] of scenario.actions.entries()) {
      const actual = evidence.rows[cursor++], ref = rootRef(action.ref);
      if (!actual) return false;
      if (action.op === 'create' && action.expect.status === 'open') creators.set(ref, actors.get(action.actor));
      const after = action.op === 'dispatch' && action.hook === 'TaskCompleted';
      const actor = action.op === 'dispatch' ? (after ? completers : creators).get(ref) : actors.get(action.actor);
      const origin = sequenceRoot(bundle, revision, scenario.id, ref);
      let receipt = receipts.get(ref) ?? null;
      if (action.op === 'dispatch' && action.expect.receipt === 'CONFIRMED') {
        const source = after ? { ...origin, ...sequenceCompletion(bundle, revision, scenario.id, ref) } : origin;
        if (!verifyReceipt(bundle, revision, scenario.id, source, actual.receipt, action.expect, after)) return false;
        if (action.expect.reportStatus === 'CREATED') {
          const child = actual.receipt.result.value.id;
          if (children.has(child) || roots.has(child)) return false;
          children.add(child);
        }
        receipt = actual.receipt;
        if (!after) receipts.set(ref, receipt);
      }
      if (after && action.expect.receipt !== 'CONFIRMED') receipt = null;
      if (action.ref !== ref && !receipt) return false;
      const targetId = action.ref === ref ? origin.parentId : receipt.result.value.id;
      if (json(actual) !== json(sequenceRow(bundle, revision, scenario, index, actor, targetId, receipt, action.expect))) return false;
      if (action.op === 'complete' && action.ref === ref && action.expect.statusCode === 200) completers.set(ref, actor);
    }
  }
  return cursor === evidence.rows.length;
}
