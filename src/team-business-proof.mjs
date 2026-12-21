import { compareMiniApp } from '@keir/runtime-node/mini-app';
import { digest, json } from './extension-catalog.mjs';
import { normalizeTeamCases } from './team-simulation.mjs';
import { observeNativeTeamBusinessCase, verifiedUpdate } from './shared-completion.mjs';
import { sequenceCompletion, sequenceEffect, sequenceRoot } from './team-sequence-proof.mjs';
import { taskDueAt } from './data.mjs';
import { normalizeTaskTags, normalizeWorkflowTitle, parseWorkflowTagsText } from './task-workflow-values.mjs';

export const TEAM_BUSINESS_CHECK = 'daymark.shared-task-bundle-check/11';
export const TEAM_CORE_BUSINESS_CHECK = 'daymark.shared-task-bundle-check/12';
export const issueTeamCoreBusiness = true;
export const teamBusinessCheck = harness => harness === TEAM_BUSINESS_CHECK || harness === TEAM_CORE_BUSINESS_CHECK;
const rootRef = ref => ref.replace(/\.(?:child|followup)$/, '');
const equals = (a, b) => json(a) === json(b);
const keys = (value, fields) => value && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const sameEffect = (effect, required) => Object.entries(required).every(([key, value]) => equals(effect?.[key], value));

function validEffect(effect, actors) {
  if (keys(effect, ['kind'])) return effect.kind === 'none';
  if (effect?.kind === 'create') return keys(effect, ['kind', 'title', 'linked', 'assigneeId', 'notes', 'priority', 'tags', 'dueAt'])
    && normalizeWorkflowTitle(effect.title) === effect.title
    && typeof effect.linked === 'boolean' && (effect.assigneeId === null || actors.has(effect.assigneeId))
    && typeof effect.notes === 'string' && effect.notes.isWellFormed() && effect.notes.length <= 4000 && validFields(effect);
  return effect?.kind === 'update' && keys(effect, ['kind', 'fields']) && validFields(effect.fields)
    && Object.keys(effect.fields).every(key => ['priority', 'tags', 'dueAt'].includes(key));
}

function validFields(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && (!Object.hasOwn(value, 'priority') || ['low', 'normal', 'high'].includes(value.priority))
    && (!Object.hasOwn(value, 'tags') || equals(normalizeTaskTags(value.tags), value.tags))
    && (!Object.hasOwn(value, 'dueAt') || taskDueAt(value.dueAt) === value.dueAt);
}

export function businessSequencePlan(input, hookChecks, hooks, linked, harness, invalid = () => null) {
  if (!keys(input, ['hookCheck', 'cases']) || !hookChecks.includes(input.hookCheck)
      || !Array.isArray(input.cases) || input.cases.length > 4 || Object.values(hooks).filter(Boolean).length < 2) return invalid('');
  const path = (i, j, field) => `/${i}/actions/${j}/${field}`;
  let cases;
  try {
    cases = normalizeTeamCases(input.cases.map(c => ({ ...c, actions: c.actions.map(({ effect, ...row }) =>
      ({ ...row, ref: row.ref.replace(/\.followup$/, '.child') })) })), { authored: true, sequence: true });
  } catch (error) { return invalid(error.fieldPath?.replace(/^\/agreement\/examples/, '') ?? '', error.caseIdSyntaxIndex); }
  const saveToGate = harness === TEAM_CORE_BUSINESS_CHECK && !linked
    && hooks.TaskCreated && hooks.TaskBeforeComplete && !hooks.TaskCompleted;
  const sameSave = harness === TEAM_CORE_BUSINESS_CHECK && !linked && hooks.TaskBeforeCreate && hooks.TaskCreated
    && !hooks.TaskBeforeComplete && !hooks.TaskCompleted;
  let witness = false, crossHook = false;
  for (const [i, c] of cases.entries()) {
    const actors = new Set(c.actors.map(a => a.userId));
    const created = new Map(), generated = new Set(), completed = new Set(), held = new Set();
    let work = c.actions.length;
    for (const [j, row] of c.actions.entries()) {
      const { ref, effect } = input.cases[i].actions[j], root = rootRef(ref);
      const create = row.op === 'create', child = root !== ref;
      if (!create && row.op !== 'complete') return invalid(path(i, j, 'op'));
      let effectValid = false;
      try { effectValid = validEffect(effect, actors); } catch { /* The business field is invalid. */ }
      if (!effectValid) return invalid(path(i, j, 'effect'));
      const success = row.expect.status === (create ? 'open' : 'completed');
      if (create ? child || (success ? (row.expect.statusCode ?? 201) !== 201 : !hooks.TaskBeforeCreate || !row.expect.statusCode)
        : completed.has(ref) || (child ? !generated.has(ref) : !created.has(ref)) || success !== (row.expect.statusCode === 200))
        return invalid(path(i, j, 'ref'));
      const after = hooks[create ? 'TaskCreated' : 'TaskCompleted'];
      if ((!success || child || !after) && effect.kind !== 'none') return invalid(path(i, j, 'effect'));
      if (success && !child && after) work++;
      if (create && success) {
        created.set(ref, effect);
        // The guard and the expected after-save effect both belong to this save.
        if (sameSave && (effect.kind === 'create' || effect.kind === 'update' && Object.keys(effect.fields).length))
          crossHook = true;
      }
      if (!create && !child && row.expect.statusCode === 422 && created.get(root)?.linked && !completed.has(`${root}.child`)) held.add(root);
      if (!create && success) {
        completed.add(ref);
        if (!child && held.has(root) && completed.has(`${root}.child`)) witness = true;
        if (!child && created.get(root)?.kind !== 'none' && after) crossHook = true;
      }
      // A native completion gate can be the second hook even when it denies completion.
      if (saveToGate && !create && !child && (success || row.expect.statusCode === 422)) {
        const save = created.get(root);
        if (save?.kind === 'update' && Object.keys(save.fields).length) crossHook = true;
      }
      if (effect.kind === 'create') generated.add(`${ref}.${create ? 'child' : 'followup'}`);
      Object.assign(row, { ref, effect });
    }
    if (work > 24) return invalid(`/${i}/actions`);
  }
  if ((linked ? !witness : !crossHook) || Buffer.byteLength(json(cases)) > 32768) return invalid('');
  return { hookCheck: input.hookCheck, cases };
}

// Core's canonical facts exclude null. Encode both complete records the same
// way so explicit null and a missing field remain different.
const coreFacts = (human, effect) => ({ human: json(human), effect: json(effect) });

export function freezeMiniAppCases(bundleDigest, { hookCheck, cases }) {
  return cases.map(scenario => {
    const expected = { bundleDigest, caseDigest: digest(json({ policy: TEAM_CORE_BUSINESS_CHECK, hookCheck, scenario })),
      rows: scenario.actions.map(({ expect, effect }, index) => ({ step: `action${index}`, facts: coreFacts(expect, effect) })) };
    const unknown = expected.rows.map(({ step }) => ({ step, state: 'UNKNOWN' }));
    const matching = expected.rows.map(row => ({ ...row, state: 'KNOWN' }));
    if (compareMiniApp(expected, { ...expected, rows: unknown }).status !== 'INCONCLUSIVE' ||
        compareMiniApp(expected, { ...expected, rows: matching }).status !== 'PASS')
      throw new Error('Ordered examples exceed the Core evidence contract');
    return expected;
  });
}

export function compareTeamMiniApp(bundle, revisionId, evidence) {
  if (!evidence || evidence.revisionId !== revisionId || evidence.executableIdentity !== bundle.executableIdentity
      || evidence.sequenceDigest !== bundle.manifest.sequenceDigest || !Array.isArray(evidence.rows)) return null;
  let cursor = 0;
  const cases = [];
  for (const [caseIndex, scenario] of bundle.sequence.cases.entries()) {
    const expected = bundle.miniApp.cases[caseIndex], rows = [];
    for (const [index, action] of scenario.actions.entries()) {
      const { step } = expected.rows[index];
      if (cursor === evidence.rows.length) {
        rows.push({ step, state: 'UNKNOWN' });
        continue;
      }
      const row = evidence.rows[cursor++];
      const actor = scenario.actors.find(a => a.id === action.actor)?.userId;
      const origin = sequenceRoot(bundle, revisionId, scenario.id, rootRef(action.ref));
      if (!row || row.scenario !== scenario.id || row.index !== index || row.actor !== actor || !equals(row.origin, origin)
          || !row.human || !Number.isInteger(row.human.statusCode) || !row.effect || !row.capture) return null;
      const human = Object.fromEntries(Object.keys(action.expect).map(field => [field, row.human[field]]));
      rows.push({ step, state: 'KNOWN', facts: coreFacts(human, row.effect) });
    }
    cases.push({ caseDigest: expected.caseDigest, verdict: compareMiniApp(expected, { ...expected, rows }) });
  }
  return cursor === evidence.rows.length ? { bundleDigest: bundle.miniApp.bundleDigest, cases } : null;
}

export async function checkTeamBusinessSequence(bundle, revisionId, check, lease) {
  const rows = [];
  for (const scenario of bundle.sequence.cases) {
    try {
      const observed = await observeNativeTeamBusinessCase(bundle, revisionId, scenario, check, lease);
      rows.push(...observed);
      if (observed.length !== scenario.actions.length) break;
    } catch (error) {
      if (error.status !== 503) throw error;
      check();
      break;
    }
  }
  const evidence = { revisionId, executableIdentity: bundle.executableIdentity, sequenceDigest: bundle.manifest.sequenceDigest, rows };
  return { ...evidence, passed: businessSequenceMatches(bundle, revisionId, evidence) };
}

export function businessSequenceMatches(bundle, revisionId, evidence) {
  if (!bundle.sequence || !evidence || evidence.revisionId !== revisionId || evidence.executableIdentity !== bundle.executableIdentity
      || evidence.sequenceDigest !== bundle.manifest.sequenceDigest || !Array.isArray(evidence.rows)) return false;
  let cursor = 0;
  for (const scenario of bundle.sequence.cases) {
    const generated = new Map(), sourceStates = new Map();
    for (const [index, action] of scenario.actions.entries()) {
      const row = evidence.rows[cursor++], ref = rootRef(action.ref);
      const origin = sequenceRoot(bundle, revisionId, scenario.id, ref), source = generated.get(action.ref);
      const actor = scenario.actors.find(a => a.id === action.actor)?.userId;
      const create = action.op === 'create', hook = create ? 'TaskCreated' : 'TaskCompleted';
      const success = action.expect.status === (create ? 'open' : 'completed');
      if (!row || row.scenario !== scenario.id || row.index !== index || row.actor !== actor || !equals(row.origin, origin)
          || row.target !== (source?.id ?? origin.parentId) || !sameEffect(row.human, action.expect) || !equals(row.effect, action.effect)) return false;
      if (create && success) sourceStates.set(row.target,
        { priority: action.priority ?? 'normal', dueAt: action.dueAt ?? null, tags: action.tags ?? [] });
      if (!success || source || !bundle.bindings[hook]) {
        const capture = !success ? { kind: 'not-performed' } : source ? { kind: 'generated-task', originEventId: source.eventId } : { kind: 'no-hook' };
        if (!equals(row.capture, capture) || Object.hasOwn(row, 'receipt')) return false;
        continue;
      }
      const id = create ? origin : sequenceCompletion(bundle, revisionId, scenario.id, ref);
      const { capture, receipt, effect } = row;
      if (capture?.kind !== 'settled' || capture.hook !== hook || capture.eventId !== id.eventId
          || capture.originalKey !== id.originalKey || capture.artifactDigest !== bundle.manifest.hooks[hook].artifactDigest
          || capture.outcome?.classification !== 'COMPLETED' || !Array.isArray(capture.outcome.effects)) return false;
      if (effect.kind === 'none') {
        if (Object.hasOwn(row, 'receipt') || capture.outcome.effects.length || capture.outcome.result?.status !== 'NO_OP') return false;
        continue;
      }
      const [runnerEffect] = capture.outcome.effects, write = bundle.bindings[hook].write;
      if (capture.outcome.effects.length !== 1 || !write || runnerEffect?.step !== write.id
          || runnerEffect.capability !== receipt?.capability || runnerEffect.state !== 'CONFIRMED'
          || receipt.eventId !== id.eventId || receipt.originalKey !== id.originalKey
          || receipt.projectId !== bundle.manifest.subject || receipt.result?.kind !== 'SUCCESS' || receipt.result.effect !== 'CONFIRMED') return false;
      if (effect.kind === 'update') {
        if (!['UPDATED', 'UNCHANGED'].includes(capture.outcome.result?.status)) return false;
        if (!verifiedUpdate({ id: id.eventId, original_key: id.originalKey, project_id: bundle.manifest.subject, source_id: row.target,
          created_task_id: null, state: 'FINISHED' }, receipt, bundle.manifest.hooks[hook].definitionId)) return false;
        const { before, after } = receipt.observation.updated;
        if (!equals(before, sourceStates.get(row.target))
            || !equals(effect.fields, Object.fromEntries(Object.entries(after).filter(([name, value]) => !equals(value, before[name]))))) return false;
        sourceStates.set(row.target, after);
      } else {
        const child = sequenceEffect(bundle, revisionId, scenario.id, id.eventId);
        if (receipt.capability !== 'tasks.create' || receipt.result.value?.id !== child
            || receipt.parentTaskId !== (effect.linked ? row.target : null) || create && receipt.effect !== 'CONFIRMED') return false;
        let args, tags;
        try { args = JSON.parse(receipt.payload); tags = parseWorkflowTagsText(args.tagsText); } catch { return false; }
        if (!args || args.projectId !== receipt.projectId || (args.parentTaskId ?? null) !== receipt.parentTaskId
            || receipt.payload !== json(args)
            || args.title !== effect.title || (args.assigneeId ?? null) !== effect.assigneeId
            || (args.priority ?? 'normal') !== effect.priority || !equals(tags, effect.tags)
            || (args.dueAt ?? null) !== effect.dueAt || (args.notes ?? '') !== effect.notes
            || capture.outcome.result?.status !== 'CREATED') return false;
        generated.set(`${ref}.${create ? 'child' : 'followup'}`, { id: child, eventId: id.eventId });
      }
    }
  }
  return cursor === evidence.rows.length;
}
