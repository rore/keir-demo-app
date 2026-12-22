import { AppError } from './data.mjs';
import { admitArtifact, BEFORE_CREATE, BEFORE_COMPLETE, TASK_CREATED, TASK_HOOK, digest, json, ownedProjectDefinition, sharedBeforeCompleteDefinition, sharedBeforeCreateDefinition, sharedCompletionDefinition, sharedCreatedDefinition } from './extension-catalog.mjs';
import { taskRuleDescription } from './task-rule-description.mjs';
import { normalizeTaskTags, normalizeWorkflowTitle } from './task-workflow-values.mjs';

export const SHARED_MANIFEST = 'daymark.shared-completion/1';
const LEGACY_CHECK = 'daymark.shared-completion-check/2';
export const SHARED_CHECK = 'daymark.shared-completion-check/3';
export const LOOKUP_CHECK = 'daymark.shared-completion-check/4';
export const PRIORITY_CHECK = 'daymark.shared-completion-check/5';
export const DUE_CHECK = 'daymark.shared-completion-check/6';
export const TAG_CHECK = 'daymark.shared-completion-check/7';
export const COMPLETED_UPDATE_CHECK = 'daymark.shared-completion-check/8';
export const GUARD_CHECK = 'daymark.shared-before-create-check/1';
export const CREATED_CHECK = 'daymark.shared-created-check/1';
export const CREATED_UPDATE_CHECK = 'daymark.shared-created-check/2';
export const OWNED_CREATED_CHECK = 'daymark.personal-owned-created-check/1';
export const OWNED_COMPLETED_CHECK = 'daymark.personal-owned-completed-check/1';
export const OWNED_CREATED_UPDATE_CHECK = 'daymark.personal-owned-created-check/2';
export const OWNED_COMPLETED_UPDATE_CHECK = 'daymark.personal-owned-completed-check/2';
export const EXACT_CREATED_CHECK = 'daymark.personal-owned-created-check/3';
export const EXACT_COMPLETED_CHECK = 'daymark.personal-owned-completed-check/3';
export const EXACT_CREATED_CREATE_CHECK = 'daymark.personal-owned-created-check/4';
export const EXACT_COMPLETED_CREATE_CHECK = 'daymark.personal-owned-completed-check/4';
export const EXACT_CREATED_LOOKUP_UPDATE_CHECK = 'daymark.personal-owned-created-check/5';
export const EXACT_COMPLETED_LOOKUP_UPDATE_CHECK = 'daymark.personal-owned-completed-check/5';
export const OWNED_GUARD_CHECK = 'daymark.shared-before-create-check/2';
const exactCreates = [EXACT_CREATED_CREATE_CHECK, EXACT_COMPLETED_CREATE_CHECK];
const exactLookupUpdates = [EXACT_CREATED_LOOKUP_UPDATE_CHECK, EXACT_COMPLETED_LOOKUP_UPDATE_CHECK];
export const exactTaskCheck = harness => [EXACT_CREATED_CHECK, EXACT_COMPLETED_CHECK, ...exactCreates, ...exactLookupUpdates].includes(harness);
export const guardCheck = harness => [GUARD_CHECK, OWNED_GUARD_CHECK].includes(harness);
const ownedUpdates = [OWNED_CREATED_UPDATE_CHECK, OWNED_COMPLETED_UPDATE_CHECK, ...exactLookupUpdates];
export const ownedProjectCheck = harness => [OWNED_CREATED_CHECK, OWNED_COMPLETED_CHECK, ...ownedUpdates, ...exactCreates].includes(harness);
export const COMPLETION_GATE_CHECK = 'daymark.shared-before-complete-check/1';
const createdChecks = [CREATED_CHECK, CREATED_UPDATE_CHECK, OWNED_CREATED_CHECK, OWNED_CREATED_UPDATE_CHECK, EXACT_CREATED_CHECK,
  EXACT_CREATED_CREATE_CHECK, EXACT_CREATED_LOOKUP_UPDATE_CHECK];
export const sharedHook = manifest => guardCheck(completionHarness(manifest)) ? BEFORE_CREATE
  : completionHarness(manifest) === COMPLETION_GATE_CHECK ? BEFORE_COMPLETE
  : createdChecks.includes(completionHarness(manifest)) ? TASK_CREATED : TASK_HOOK;
const dueChecks = [DUE_CHECK, TAG_CHECK];
const combinedUpdateChecks = [CREATED_UPDATE_CHECK, COMPLETED_UPDATE_CHECK, ...ownedUpdates, EXACT_CREATED_CHECK, EXACT_COMPLETED_CHECK];
export const hasLookupCases = harness => ownedProjectCheck(harness) || [...createdChecks, EXACT_COMPLETED_CHECK, COMPLETED_UPDATE_CHECK, LOOKUP_CHECK, PRIORITY_CHECK, ...dueChecks].includes(harness);
export const projectRefValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const sourceExpectation = value => value && ['sourceAfter', 'sourceDueAt', 'sourcePriority', 'sourceTags'].find(key => Object.hasOwn(value, key)) || null;
export const SAME_PROJECT = 'SAME_PROJECT';
const hooks = ['TaskBeforeComplete', 'TaskBeforeCreate', 'TaskCompleted', 'TaskCreated'];
const unavailable = () => new AppError(503, 'The exact shared completion revision is unavailable.');
const keys = (value, names) => value && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
// The exact installed 0.5.0 package ships the compiler-compatible JSON codec but doesn't export it at its entry point.
// Keep the private import isolated here; if the pinned layout changes, shared authoring fails closed.
const codec = await import(new URL('./canonical.js', import.meta.resolve('@keir/runtime-node'))).catch(() => null);
export function canonicalSourceDigest(source) {
  if (!codec) throw unavailable();
  try {
    const bytes = Buffer.from(source);
    return digest(codec.canonicalBytes(codec.parseModelJson(bytes)));
  } catch { throw new AppError(400, 'Use Keir JSON source for shared completion.'); }
}

export function sharedHost(scope, harness) {
  if (exactTaskCheck(harness) || harness === OWNED_GUARD_CHECK) {
    if (scope !== 'PERSONAL') throw unavailable();
    return exactTaskCheck(harness) ? ownedProjectDefinition(sharedHook({ harness }),
      exactLookupUpdates.includes(harness) ? '5' : exactCreates.includes(harness) ? '4' : '3')
      : sharedBeforeCreateDefinition(scope, '2');
  }
  if (ownedProjectCheck(harness)) {
    if (scope !== 'PERSONAL') throw unavailable();
    return ownedProjectDefinition(sharedHook({ harness }), ownedUpdates.includes(harness) ? '2' : '1');
  }
  return harness === GUARD_CHECK ? sharedBeforeCreateDefinition(scope)
    : harness === COMPLETION_GATE_CHECK ? sharedBeforeCompleteDefinition(scope)
    : harness === CREATED_UPDATE_CHECK ? sharedCreatedDefinition(scope, '2')
    : harness === CREATED_CHECK ? sharedCreatedDefinition(scope)
    : sharedCompletionDefinition(scope, harness === COMPLETED_UPDATE_CHECK ? '6' : harness === TAG_CHECK ? '5' : harness === DUE_CHECK ? '4'
      : harness === PRIORITY_CHECK ? '3' : harness === LOOKUP_CHECK ? '2' : '1');
}
export function scopedCompletionManifest(scope, subject, source, artifact, cases, harness = TAG_CHECK) {
  const host = sharedHost(scope, harness), hook = host.pins.hook;
  const model = JSON.parse(host.dcmBytes);
  const binding = { ...host.pins, grants: Object.keys(model.capabilities),
     placement: hook === BEFORE_CREATE ? 'before-native-create' : hook === BEFORE_COMPLETE ? 'before-native-completion'
       : hook === TASK_CREATED ? 'after-native-create' : 'after-native-completion',
    rawSourceDigest: digest(source), artifactDigest: digest(artifact),
    compiledSourceDigest: canonicalSourceDigest(source) };
  return { format: SHARED_MANIFEST, scope, subject, caseDigest: digest(json(cases)),
    ...(harness !== LEGACY_CHECK && { harness }),
    hooks: Object.fromEntries(hooks.map(id => [id, id === hook ? binding : null])) };
}

export const completionHarness = manifest => Object.hasOwn(manifest, 'harness') ? manifest.harness : LEGACY_CHECK;

export function readCompletionManifest(scope, subject, manifest, source, artifact, cases, aggregateExamples = false) {
  try {
    const harness = completionHarness(manifest);
    cases = completionCases(cases, harness, aggregateExamples);
    if (typeof source !== 'string' || !source.length || !source.isWellFormed() || Buffer.byteLength(source) > 65536
        || !(artifact instanceof Uint8Array) || !artifact.byteLength || artifact.byteLength > 1048576
        || !keys(manifest?.hooks, hooks) || json(manifest) !== json(scopedCompletionManifest(scope, subject, source, artifact, cases, harness)))
      throw unavailable();
    const host = sharedHost(scope, harness), hook = host.pins.hook;
    const checked = admitArtifact(artifact, host);
    if (checked.sourceDigest !== manifest.hooks[hook].compiledSourceDigest) throw unavailable();
    const write = checked.steps.find(step => step.op === 'CALL' && ['tasks.create', 'tasks.update'].includes(step.capability));
    return { host, artifact: Buffer.from(artifact), manifest, harness, cases, hook, write, returnedStatus: checked.return.fields.status,
      ...(harness === COMPLETION_GATE_CHECK && { usesLinkedTask: checked.steps.some(step => step.capability === 'tasks.linkedTask') }),
      executableIdentity: digest(json(manifest)) };
  } catch { throw unavailable(); }
}

export function completionOffer(input) {
  const hook = input?.bindings?.[BEFORE_CREATE] === null ? TASK_HOOK : BEFORE_CREATE;
  const source = input?.bindings?.[hook], harness = hook === BEFORE_CREATE ? GUARD_CHECK : TAG_CHECK;
  if (!keys(input, ['bindings', 'cases']) || !keys(input.bindings, hooks)
      || hooks.some(id => id !== hook && input.bindings[id] !== null)
      || typeof source !== 'string' || !source.isWellFormed() || !source.trim() || Buffer.byteLength(source) > 65536)
    throw new AppError(400, 'Supply one rule and explicitly absent unused bindings.');
  canonicalSourceDigest(source);
  return { hook, harness, source, cases: completionCases(input.cases, harness) };
}

export function completionCases(cases, harness = TAG_CHECK, aggregateExamples = false) {
  const invalid = (casePath = '', caseHint, caseField = casePath) =>
    Object.assign(new AppError(400, 'Supply independent bounded completion examples.'), { casePath, caseHint, caseField });
  if (![LEGACY_CHECK, SHARED_CHECK, COMPLETION_GATE_CHECK].includes(harness) && !guardCheck(harness) && !hasLookupCases(harness)) throw invalid();
  const lookup = hasLookupCases(harness), full = harness !== LEGACY_CHECK, owned = ownedProjectCheck(harness);
  const exact = exactTaskCheck(harness), ownedGuard = harness === OWNED_GUARD_CHECK;
  const fields = ['title', 'dueAt', 'linked', 'assigneeId', ...(full ? ['project', 'notes', 'tags', 'priority'] : [])];
  const inputFields = ['id', 'title', 'tags', 'occurredAt', 'expect', ...(full ? ['priority'] : []),
     ...(owned ? ['projectId', 'openProjects'] : lookup && !exact ? ['openTitles'] : []), ...(exact ? ['referenceTasks'] : [])];
  const title = value => {
    try { return normalizeWorkflowTitle(value) === value; } catch { return false; }
  };
  const instant = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value && value >= '0001-01-01';
  const priority = value => ['low', 'normal', 'high'].includes(value);
  const due = value => value === null || instant(value);
  const canonicalTags = value => {
    try { return json(normalizeTaskTags(value)) === json(value); } catch { return false; }
  };
  const titleHint = 'Use an exact trimmed task title of 1–120 characters.';
  const instantHint = 'Use a valid UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ format.';
  const tagsHint = 'Use up to eight distinct canonical tags in saved order: trimmed, lowercase, NFC, 1–32 characters each, without commas or control characters.';
  const titles = values => Array.isArray(values) && values.length <= 8 && new Set(values).size === values.length && values.every(title);
  const projectRows = rows => Array.isArray(rows) && rows.length <= 4
    && rows.every(row => keys(row, ['projectId', 'titles']) && projectRefValid(row.projectId) && titles(row.titles))
    && new Set(rows.map(row => row.projectId)).size === rows.length;
  const referenceTasks = (rows, required) => Array.isArray(rows) && rows.length <= 4 && (!required || rows.length > 0)
    && rows.every(row => keys(row, ['id', 'projectId', 'title', 'priority', 'tags', 'dueAt', 'status'])
      && projectRefValid(row.id) && projectRefValid(row.projectId) && title(row.title)
      && priority(row.priority) && canonicalTags(row.tags) && due(row.dueAt) && ['OPEN', 'COMPLETED'].includes(row.status))
    && new Set(rows.map(row => row.id)).size === rows.length;
  if (!Array.isArray(cases) || !cases.length || !aggregateExamples && cases.length > 8)
    throw invalid('', aggregateExamples ? 'Supply at least one example for the hook.' : 'Supply one to eight examples for the hook.');
  const ids = new Set();
  for (const [index, c] of cases.entries()) {
    const invalidCase = (field = '', hint, detail = field) => invalid(`/${index}${field}`, hint, `/${index}${detail}`);
    function checkCandidate(candidate) {
      try { completionCases([candidate], GUARD_CHECK); }
      catch (error) {
        if (error instanceof AppError && error.status === 400)
          throw invalidCase(error.casePath.slice(2), error.caseHint, error.caseField.slice(2));
        throw error;
      }
    }
    if (ownedGuard) {
      const { referenceTasks: tasks, openProjects, ...candidate } = c ?? {};
      if (!referenceTasks(tasks, false)) throw invalidCase('/referenceTasks');
      if (!projectRows(openProjects)) throw invalidCase('/openProjects');
      if (Object.hasOwn(candidate, 'openTitles') || ids.has(candidate.id)) throw invalidCase();
      checkCandidate(candidate);
      ids.add(candidate.id);
      continue;
    }
    if (harness === COMPLETION_GATE_CHECK) {
      if (!keys(c, ['id', 'projectId', 'title', 'priority', 'tags', 'hasNotes', 'hasDueDate', 'linkedStatus', 'expect'])) throw invalidCase();
      if (!title(c.title)) throw invalidCase('/title', titleHint);
      if (![null, 'MISSING', 'OPEN', 'COMPLETED'].includes(c.linkedStatus))
        throw invalidCase('/linkedStatus', 'Use MISSING, OPEN or COMPLETED for a linked-task example, or null without a linked read.');
      const { title: _title, linkedStatus, ...candidate } = c;
      checkCandidate(candidate);
      if (ids.has(c.id)) throw invalidCase();
      ids.add(c.id); continue;
    }
    if (harness === GUARD_CHECK) {
      const e = c?.expect;
      const openTitles = Object.hasOwn(c ?? {}, 'openTitles');
      if (!keys(c, ['id', 'projectId', 'priority', 'tags', 'hasNotes', 'hasDueDate', 'expect', ...(openTitles ? ['openTitles'] : [])]) || typeof c.id !== 'string'
          || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id) || ids.has(c.id) || typeof c.projectId !== 'string'
          || !/^[A-Za-z0-9_-]{1,128}$/.test(c.projectId) || !priority(c.priority)
          || typeof c.hasNotes !== 'boolean' || typeof c.hasDueDate !== 'boolean') throw invalidCase();
      if (!canonicalTags(c.tags)) throw invalidCase('/tags', tagsHint);
      if (openTitles && !titles(c.openTitles)) throw invalidCase('/openTitles', 'Use up to eight distinct exact open task titles.');
      if (!keys(e, ['decision', 'message']) || typeof e.message !== 'string' || !e.message.isWellFormed()
          || Buffer.byteLength(e.message) > 256 || (e.decision === 'ALLOW' ? e.message !== '' : e.decision !== 'DENY' || !e.message.trim()))
        throw keys(e, ['decision', 'message']) && ['ALLOW', 'DENY'].includes(e.decision)
          ? invalidCase('/expect', 'Use an empty message for ALLOW or a nonblank message of at most 256 UTF-8 bytes for DENY.', '/expect/message')
          : invalidCase('/expect', 'Supply a decision of ALLOW or DENY and its message.');
      ids.add(c.id);
      continue;
    }
    const dueInput = (owned || exact || createdChecks.includes(harness) || harness === COMPLETED_UPDATE_CHECK || dueChecks.includes(harness))
      && Object.hasOwn(c ?? {}, 'sourceDueAt');
    if ((owned || exact) && !dueInput || dueInput && !due(c.sourceDueAt)) throw invalidCase('/sourceDueAt', `${instantHint} Use null for no due time.`);
    if (!keys(c, dueInput ? [...inputFields, 'sourceDueAt'] : inputFields) || typeof c.id !== 'string'
        || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id) || ids.has(c.id)) throw invalidCase();
    if (!title(c.title)) throw invalidCase('/title', titleHint);
    if (!instant(c.occurredAt)) throw invalidCase('/occurredAt', instantHint);
    if (full && !priority(c.priority)) throw invalidCase('/priority');
    if (!canonicalTags(c.tags)) throw invalidCase('/tags', tagsHint);
    if (exact && !referenceTasks(c.referenceTasks, true)) throw invalidCase('/referenceTasks');
    if (owned && !projectRefValid(c.projectId)) throw invalidCase('/projectId');
    if (owned && (!projectRows(c.openProjects) || !c.openProjects.some(row => row.projectId === c.projectId))) throw invalidCase('/openProjects');
    if (!owned && lookup && !exact && !titles(c.openTitles))
      throw invalidCase('/openTitles', 'Use up to eight distinct exact open task titles.');
    ids.add(c.id);
    const e = c.expect;
    const badOutcome = (field, hint) => invalidCase('/expect', hint, `/expect${field}`);
    if (combinedUpdateChecks.includes(harness) && dueInput && keys(e, ['sourceAfter'])
        && keys(e.sourceAfter, ['priority', 'dueAt', 'tags'])) {
      if (!priority(e.sourceAfter.priority)) throw badOutcome('/sourceAfter/priority', 'Use low, normal or high priority.');
      if (!due(e.sourceAfter.dueAt)) throw badOutcome('/sourceAfter/dueAt', `${instantHint} Use null for no due time.`);
      if (!canonicalTags(e.sourceAfter.tags)) throw badOutcome('/sourceAfter/tags', tagsHint);
      continue;
    }
    if ((ownedUpdates.includes(harness) || exact && !owned) && e !== null) throw invalidCase('/expect');
    if ([PRIORITY_CHECK, ...dueChecks].includes(harness) && keys(e, ['sourcePriority'])) {
      if (!priority(e.sourcePriority)) throw badOutcome('/sourcePriority', 'Use low, normal or high priority.');
      continue;
    }
    if (dueInput && dueChecks.includes(harness) && keys(e, ['sourceDueAt'])) {
      if (!due(e.sourceDueAt)) throw badOutcome('/sourceDueAt', `${instantHint} Use null for no due time.`);
      continue;
    }
    if (harness === TAG_CHECK && keys(e, ['sourceTags'])) {
      if (!canonicalTags(e.sourceTags)) throw badOutcome('/sourceTags', tagsHint);
      continue;
    }
    if (e === null) continue;
    if (!keys(e, fields)) throw badOutcome('', combinedUpdateChecks.includes(harness)
      ? 'Use the full creation outcome or a sourceAfter record with priority, dueAt and tags. A sourceAfter row needs an explicit sourceDueAt input. Use null only for no write.'
      : 'Use the full creation outcome for a create, or the selected model’s supported single-field update outcome for an update. Use null only for no write.');
    if (!title(e.title)) throw badOutcome('/title', titleHint);
    if (!due(e.dueAt)) throw badOutcome('/dueAt', `${instantHint} Use null for no due time.`);
    if (typeof e.linked !== 'boolean') throw badOutcome('/linked', 'Use a boolean for whether the task is linked.');
    if (e.assigneeId !== null && !projectRefValid(e.assigneeId)) throw badOutcome('/assigneeId', 'Use an exact teammate ID from discovery or null for no assignee.');
    if (!full) continue;
    if (owned ? !projectRefValid(e.project) || !c.openProjects.some(row => row.projectId === e.project) || e.linked || e.assigneeId !== null
      : e.project !== SAME_PROJECT) throw badOutcome(owned ? '' : '/project', 'Use the supported destination and placement for the selected model.');
    if (typeof e.notes !== 'string' || !e.notes.isWellFormed() || e.notes.length > 4000)
      throw badOutcome('/notes', 'Use well-formed notes of at most 4,000 characters.');
    if (!canonicalTags(e.tags)) throw badOutcome('/tags', tagsHint);
    if (!priority(e.priority)) throw badOutcome('/priority', 'Use low, normal or high priority.');

  }
  return JSON.parse(json(cases));
}

const updateChanges = c => sourceExpectation(c.expect) === 'sourceAfter'
  ? json(c.expect.sourceAfter) !== json({ priority: c.priority, dueAt: c.sourceDueAt, tags: c.tags })
  : sourceExpectation(c.expect) === 'sourceTags' ? json(c.expect.sourceTags) !== json(c.tags)
  : sourceExpectation(c.expect) === 'sourceDueAt' ? c.expect.sourceDueAt !== c.sourceDueAt : c.expect.sourcePriority !== c.priority;

export function completionChecksPass(binding, checks) {
  return Array.isArray(checks) && checks.length === binding.cases.length && binding.cases.every((c, index) => {
    const entry = checks[index], write = binding.write;
    if (binding.harness === COMPLETION_GATE_CHECK) return entry?.id === c.id && entry.classification === 'COMPLETED'
      && entry.effect === 'NONE' && entry.branch === c.expect.decision && json(entry.observed) === json(c.expect)
      && entry.linkedStatus === c.linkedStatus;
    if (binding.harness === GUARD_CHECK) return entry?.id === c.id && entry.classification === 'COMPLETED'
      && entry.effect === 'NONE' && entry.branch === c.expect.decision && json(entry.observed) === json(c.expect)
      && Array.isArray(entry.openMatches) && entry.openMatches.every(match => keys(match, ['title', 'matches'])
         && typeof match.title === 'string' && match.matches === (c.openTitles ?? []).includes(match.title));
    if (binding.harness === OWNED_GUARD_CHECK || exactTaskCheck(binding.harness)) {
      if (!Array.isArray(entry?.taskReads) || !entry.taskReads.every(task => c.referenceTasks.some(row => json(row) === json(task)))) return false;
      if (binding.harness === OWNED_GUARD_CHECK) return entry.id === c.id && entry.classification === 'COMPLETED' && entry.effect === 'NONE'
        && entry.branch === c.expect.decision && json(entry.observed) === json(c.expect)
        && Array.isArray(entry.openMatches) && entry.openMatches.every(match => keys(match, ['projectId', 'title', 'matches'])
          && typeof match.title === 'string' && c.openProjects.some(p => p.projectId === match.projectId
            && match.matches === (p.titles.includes(match.title) || c.referenceTasks.some(task =>
              task.projectId === p.projectId && task.title === match.title && task.status === 'OPEN'))));
    }
    const update = sourceExpectation(c.expect);
    return entry?.id === c.id && entry.classification === 'COMPLETED' && json(entry.observed) === json(c.expect)
      && entry.effect === (c.expect ? 'CONFIRMED' : 'NONE')
      && entry.status === (update ? 'UPDATED' : c.expect ? 'CREATED' : 'NO_OP')
      && entry.branch === (update ? updateChanges(c) ? 'UPDATED' : 'UNCHANGED'
        : c.expect ? 'CREATED' : write ? 'SKIPPED' : 'NO_WRITE')
       && (ownedProjectCheck(binding.harness) ? Array.isArray(entry.openMatches) && entry.openMatches.every(match =>
         keys(match, ['projectId', 'title', 'matches']) && typeof match.title === 'string'
         && c.openProjects.some(project => project.projectId === match.projectId && match.matches ===
            (project.titles.includes(match.title) || binding.hook === TASK_CREATED && c.projectId === match.projectId && c.title === match.title
              || exactTaskCheck(binding.harness) && c.referenceTasks.some(task =>
                task.projectId === match.projectId && task.title === match.title && task.status === 'OPEN'))))
        : exactTaskCheck(binding.harness) ? Array.isArray(entry.openMatches) && !entry.openMatches.length
        : !hasLookupCases(binding.harness) || Array.isArray(entry.openMatches) && entry.openMatches.every(match =>
        keys(match, ['title', 'matches']) && typeof match.title === 'string'
         && match.matches === (c.openTitles.includes(match.title) || createdChecks.includes(binding.harness) && c.title === match.title)));
  });
}

export function completionReportBound(binding, revisionId, report) {
  return report?.harness === binding.harness && report.revisionId === revisionId
    && report.executableIdentity === binding.executableIdentity && report.caseDigest === binding.manifest.caseDigest
    && Array.isArray(report.checks) && report.checks.length === binding.cases.length
    && binding.cases.every((c, i) => report.checks[i]?.id === c.id);
}

export function completionReportMatches(binding, revisionId, report) {
  return completionReportBound(binding, revisionId, report) && report.passed === true && completionChecksPass(binding, report.checks);
}

export function decisiveExamples(binding, { conditions, when }, lookupMatches, feedback, usePriorityMembership = true) {
  const { cases, hook, manifest, write } = binding;
  const created = hook === TASK_CREATED, guard = hook === BEFORE_CREATE;
  const groupedOwnedGuard = guard && binding.harness === OWNED_GUARD_CHECK && when;
  if (created && conditions.some(c => c.field === 'status')) return false;
  const tree = when ?? { op: 'all', children: conditions.map((_, index) => index) };
  const strictDue = conditions.some(condition => condition.field === 'duePresence');
  if (strictDue && cases.some(c => !Object.hasOwn(c, 'sourceDueAt'))) return false;
  function passes(node, values, disabledGroup) {
    if (node === disabledGroup || disabledGroup instanceof Set && disabledGroup.has(node)) return false;
    if (typeof node === 'number') return values[node];
    const matches = child => passes(child, values, disabledGroup);
    return node.op === 'all' ? node.children.every(matches) : node.children.some(matches);
  }
  const rows = cases.map(({ id, expect, ...facts }, i) => {
    const { sourceDueAt, ...input } = facts;
    const dueAt = Object.hasOwn(facts, 'sourceDueAt') ? sourceDueAt : write?.capability === 'tasks.update' ? facts.occurredAt : null;
    const source = { ...input, ...(!guard && { sourceDueAt: dueAt }), openTitles: [...(facts.openTitles ?? [])].sort() };
    // Only witness comparisons use canonical order; saved cases keep their exact order and digests.
    if (groupedOwnedGuard) source.openProjects = facts.openProjects.map(project => ({ ...project, titles: [...project.titles].sort() }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId));
    const values = conditions.map(condition => {
      const { field, value, title = value, negated, taskId } = condition;
      const reference = strictDue && taskId;
      const task = reference ? facts.referenceTasks?.find(task => task.id === taskId) : source;
      if (!task) return false;
      switch (field) {
        case 'openMatch': return lookupMatches(facts, i, title, condition);
        case 'noOpenMatch': return !lookupMatches(facts, i, title, condition);
        case 'tag': return task.tags.includes(value) !== Boolean(negated);
        case 'tagCount': return source.tags.length > value;
        case 'status': return value === (reference ? task.status : created ? 'OPEN' : 'COMPLETED');
        case 'dueAbsent': return (reference ? task.dueAt : dueAt) === null;
        case 'duePresence': return (dueAt !== null) === (value === 'present');
        default: return task[field] === value;
      }
    });
    return { source, values, applies: guard ? expect.decision === 'DENY' : !!expect, number: i + 1 };
  });
  const branches = guard ? 'deny/allow' : 'apply/skip';
  const mismatch = rows.find(row => passes(tree, row.values) !== row.applies);
  if (mismatch) {
    feedback?.push(`Example ${mismatch.number}: its ${branches} expectation disagrees with the condition tree.`);
    return false;
  }
  // A Boolean guard input flips both of its predicates in the same example pair.
  const identities = conditions.map(({ field, value, title, taskId }) =>
    json([field, field === 'duePresence' || guard && typeof value === 'boolean' ? null : value ?? title,
      ...(strictDue && taskId ? [taskId] : [])]));
  const memberships = new Map();
  function collect(node) {
    if (typeof node === 'number') return;
    if (node.excludedPriority !== undefined) {
      for (const index of node.children) memberships.set(index, node);
    } else node.children.forEach(collect);
  }
  if (usePriorityMembership) collect(tree);
  const variable = new Map();
  conditions.forEach(({ field }, index) => {
    if (!memberships.has(index) && field !== 'duePresence' && (field !== 'status' || strictDue && conditions[index].taskId)
        && (field !== 'projectId' || manifest.scope !== 'TEAM'))
      variable.set(identities[index], index);
  });
  if (!variable.size && !memberships.size && !strictDue) {
    feedback?.push('No condition in this tree can vary in these examples.');
    return false;
  }
  let decisive = true;
  const dueLeaves = new Map();
  // A chain of the same operator shares witnesses; a different operator starts a separate arm.
  function collectDueSiblings(node, siblings, parentOp) {
    if (typeof node !== 'number') {
      const chain = node.op === parentOp ? siblings : new Map();
      for (const child of node.children) collectDueSiblings(child, chain, node.op);
      return;
    }
    const { field, step, value } = conditions[node];
    if (field !== 'duePresence') return;
    const key = json([step, value]);
    if (!siblings.has(key)) {
      const indices = new Set();
      siblings.set(key, indices);
      dueLeaves.set(node, indices);
    }
    siblings.get(key).add(node);
  }
  if (strictDue) collectDueSiblings(tree, new Map());
  for (const index of [...variable.values(), ...memberships.keys(), ...dueLeaves.keys()]) {
    const identity = identities[index];
    const { field, value, title = value, step, taskId, projectId } = conditions[index];
    const ownedGuardLookup = groupedOwnedGuard && field === 'openMatch';
    const group = memberships.get(index);
    function otherFacts({ source }) {
      const facts = { ...source };
      if (strictDue && taskId) facts.referenceTasks = facts.referenceTasks.map(task => {
        if (task.id !== taskId) return task;
        const reference = { ...task };
        if (field === 'tag') reference.tags = reference.tags.filter(tag => tag !== value);
        else delete reference[field === 'dueAbsent' ? 'dueAt' : field];
        return reference;
      });
      else if (field === 'tag') facts.tags = facts.tags.filter(tag => tag !== value);
      else if (field === 'tagCount') delete facts.tags;
      else if (field === 'openMatch' || field === 'noOpenMatch') {
        if ((strictDue || ownedGuardLookup) && facts.openProjects) facts.openProjects = facts.openProjects.map(project =>
          project.projectId === (projectId ?? facts.projectId) ? { ...project, titles: project.titles.filter(open => open !== title) } : project);
        else facts.openTitles = facts.openTitles.filter(open => open !== title);
      } else delete facts[['dueAbsent', 'duePresence'].includes(field) ? 'sourceDueAt' : field];
      return json(facts);
    }
    let near;
    const witnessed = rows.some(a => a.applies && rows.some(b => {
      if (b.applies || a.values[index] === b.values[index]
          || ownedGuardLookup && a.source.projectId === projectId
          || field === 'duePresence' && (!a.values[index] || passes(tree, a.values, dueLeaves.get(index)))
          || group && (!a.values[index] || b.source.priority !== group.excludedPriority || passes(tree, a.values, group))
          || !a.values.every((truth, i) => truth === b.values[i] || identities[i] === identity
            || group && conditions[i].field === 'priority' && conditions[i].step === step)) return false;
     // A single exact-tag near miss can substitute a different singleton tag.
     const substituteTag = strictDue && field === 'tag' && !taskId && a.source.tags.length === 1 && b.source.tags.length === 1;
     const left = otherFacts(substituteTag ? { source: { ...a.source, tags: [] } } : a);
     const right = otherFacts(substituteTag ? { source: { ...b.source, tags: [] } } : b);
      if (left === right) return true;
      if (feedback && !near) near = { apply: a.number, skip: b.number, left, right };
      return false;
    }));
    if (witnessed) continue;
    if (!feedback) return false;
    decisive = false;
    const prefix = `Condition ${index + 1} (${field}) has no independent ${branches} pair.`;
    if (near) {
      const left = JSON.parse(near.left), right = JSON.parse(near.right);
      const different = ['projectId', 'title', 'priority', 'tags', 'occurredAt', 'sourceDueAt', 'openTitles', 'openProjects', 'hasNotes', 'hasDueDate']
        .filter(key => json(left[key]) !== json(right[key]));
      feedback.push(`${prefix} Apply example ${near.apply} and skip example ${near.skip} differ in unrelated facts: ${different.join(', ')}.`);
    } else feedback.push(`${prefix} Start from a shared baseline and change only this condition's facts.`);
    if (feedback.length === 8) break;
  }
  return decisive;
}

export function hasMatchedLinkedStates(cases) {
  if (cases.some(c => c.linkedStatus === null)) return false;
  const groups = new Map();
  for (const { id, expect, linkedStatus, ...facts } of cases) {
    const key = json(facts);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(linkedStatus, expect.decision);
  }
  return [...groups.values()].some(states => states.size === 3 && new Set(states.values()).size === 2);
}

export function completionProofMatches(binding, revisionId, report, options) {
  const { write, cases } = binding;
  if (options?.triggerDuePresence && [TASK_CREATED, TASK_HOOK].includes(binding.hook)) {
    const description = taskRuleDescription(JSON.parse(binding.artifact), binding.host, options);
    const steps = [...new Set(description.conditions?.filter(c => c.field === 'duePresence').map(c => c.step))];
    if (steps.length && (!completionReportMatches(binding, revisionId, report)
        || !cases.every((c, i) => Object.hasOwn(c, 'sourceDueAt') && json(report.checks[i].triggerDueReads)
          === json(steps.map(step => ({ step, dueAt: c.sourceDueAt }))))
        || !decisiveExamples(binding, description, (_facts, i) => report.checks[i].openMatches[0]?.matches === true)))
      return false;
  }
  if (binding.harness === OWNED_GUARD_CHECK || exactTaskCheck(binding.harness)) {
    const guard = binding.harness === OWNED_GUARD_CHECK, create = exactCreates.includes(binding.harness);
    const lookupUpdate = exactLookupUpdates.includes(binding.harness);
    const description = taskRuleDescription(JSON.parse(binding.artifact), binding.host,
      options?.triggerDuePresence || guard && options?.groupedOwnedGuardLookup ? options : undefined);
    const destination = description.action?.fields.projectId;
    if (description.coverage !== 'complete' || !completionReportMatches(binding, revisionId, report)
      || (!guard && (create ? write?.capability !== 'tasks.create' || !destination
        || description.action.fields.priority?.kind === 'taskField' && !cases.some(c => c.expect && c.priority !== 'normal')
        : write?.capability !== 'tasks.update' || !cases.some(c => c.expect && updateChanges(c))))) return false;
    const conditions = guard ? description.guard.conditions : description.conditions;
    const taskId = conditions.find(c => c.taskId)?.taskId;
    const lookup = (guard || create || lookupUpdate) && conditions.find(c => ['openMatch', 'noOpenMatch'].includes(c.field));
    if (guard && description.guard.when) {
      if (!lookup?.projectId || !report.checks.every(({ taskReads, openMatches }) => !taskReads.length && openMatches.length === 1
          && openMatches[0].projectId === lookup.projectId && openMatches[0].title === lookup.value)) return false;
      return decisiveExamples(binding, description.guard, (_facts, i) => report.checks[i].openMatches[0].matches);
    }
    if (lookupUpdate && (!taskId || !lookup?.projectId)) return false;
    const fixedSameProject = lookupUpdate && conditions.some(c => c.field === 'projectId' && c.value === lookup.projectId);
    const witnesses = cases.map(({ id, expect, referenceTasks, openProjects, ...input }, i) => {
      const { taskReads, openMatches } = report.checks[i];
      if (create) {
        const target = destination.kind === 'literal' ? destination.value : input.projectId;
        if (!openProjects.some(p => p.projectId === target) || expect && expect.project !== target) return null;
      }
      const selected = referenceTasks.find(task => task.id === taskId);
      if (taskId ? taskReads.length !== 1 || !selected || json(selected) !== json(taskReads[0]) : taskReads.length) return null;
      const [match] = openMatches;
      const lookupId = lookup && (lookup.projectId ?? input.projectId), lookupTitle = lookup && (lookup.title ?? lookup.value);
      if (lookup ? openMatches.length !== 1 || match.projectId !== lookupId || match.title !== lookupTitle : openMatches.length) return null;
      const projects = openProjects?.map(p => ({ ...p, titles: [...p.titles].sort() })).sort((a, b) => a.projectId.localeCompare(b.projectId));
      const titlesWithoutMatch = projects?.map(p => p.projectId === lookupId ? { ...p, titles: p.titles.filter(t => t !== lookupTitle) } : p);
      const facts = [input, referenceTasks.filter(task => task.id !== taskId).sort((a, b) => a.id.localeCompare(b.id))];
      return { applies: guard ? expect.decision === 'DENY' : !!expect, changed: guard || create || !expect || updateChanges(cases[i]),
        taskFacts: json([facts, projects, ...(create || lookupUpdate ? [match?.matches] : [])]), lookupFacts: json([facts, selected, titlesWithoutMatch]),
        selected: json(selected ?? null), match: match?.matches, external: input.projectId !== lookupId };
    });
    if (witnesses.some(row => !row)) return false;
    const pair = (facts, variable, allowed) => witnesses.some(a => a.applies && a.changed && allowed(a)
      && witnesses.some(b => !b.applies && allowed(b) && a[facts] === b[facts] && a[variable] !== b[variable]));
    return (!taskId || pair('taskFacts', 'selected', () => true))
      && (!lookup || pair('lookupFacts', 'match', row => create || (fixedSameProject ? !row.external : row.external)));
  }
  if (ownedProjectCheck(binding.harness)) {
    const description = taskRuleDescription(JSON.parse(binding.artifact), binding.host, options?.triggerDuePresence ? options : undefined);
    const update = ownedUpdates.includes(binding.harness);
    const destination = description.action?.fields.projectId;
    const lookup = description.conditions?.find(c => ['noOpenMatch', 'openMatch'].includes(c.field));
    if (description.coverage !== 'complete'
        || (update ? write?.capability !== 'tasks.update' || !lookup?.projectId || !cases.some(c => c.expect && updateChanges(c))
          : write?.capability !== 'tasks.create' || !destination)
        || !cases.some(c => c.expect) || Object.hasOwn(write, 'when') && !cases.some(c => c.expect === null)
        || description.action.fields.priority?.kind === 'taskField' && !cases.some(c => c.expect && c.priority !== 'normal')
        || !completionReportMatches(binding, revisionId, report)) return false;
    const hits = new Set(), misses = new Set();
    for (const [i, { id, expect, openProjects, ...source }] of cases.entries()) {
      if (!update) {
        const target = destination.kind === 'literal' ? destination.value : source.projectId;
        if (!openProjects.some(p => p.projectId === target) || expect && expect.project !== target) return false;
      }
      const [observed] = report.checks[i].openMatches;
      if (!lookup) {
        if (observed) return false;
        continue;
      }
      const projectId = lookup.projectId ?? source.projectId;
      if (!observed || report.checks[i].openMatches.length !== 1 || observed.projectId !== projectId || observed.title !== lookup.title) return false;
      if (update && (projectId === source.projectId || expect && !updateChanges(cases[i]))) continue;
      // Match independent case pairs with every other fact, including other projects' titles, held constant.
      const facts = json([source, openProjects.map(p => ({ ...p, titles: p.titles.filter(t => p.projectId !== projectId || t !== lookup.title).sort() }))
        .sort((a, b) => a.projectId.localeCompare(b.projectId))]);
      if (observed.matches && Boolean(expect) === (lookup.field === 'openMatch')) hits.add(facts);
      if (!observed.matches && Boolean(expect) !== (lookup.field === 'openMatch')) misses.add(facts);
    }
    return !lookup || [...hits].some(facts => misses.has(facts));
  }
  if (binding.harness === COMPLETION_GATE_CHECK) {
    const gate = taskRuleDescription(JSON.parse(binding.artifact), binding.host).gate;
    if (!gate || !completionReportMatches(binding, revisionId, report)
        || new Set(cases.map(c => c.expect.decision)).size !== 2) return false;
    return gate.linked ? hasMatchedLinkedStates(cases) : cases.every(c => c.linkedStatus === null);
  }
  if (binding.harness === GUARD_CHECK) {
    const description = taskRuleDescription(JSON.parse(binding.artifact), binding.host, options);
    if (description.coverage !== 'complete' || !completionReportMatches(binding, revisionId, report)
         || binding.manifest.scope === 'TEAM' && cases.some(c => c.projectId !== binding.manifest.subject)) return false;
    const lookup = description.guard.conditions.find(c => c.field === 'openMatch');
    if (description.guard.when) {
      if (!report.checks.every(({ openMatches }) => lookup
        ? openMatches.length === 1 && openMatches[0].title === lookup.value : openMatches.length === 0)) return false;
      return decisiveExamples(binding, description.guard, (_facts, i) => report.checks[i].openMatches[0].matches);
    }
    const allow = new Set(), deny = new Set();
    for (const [i, { id, expect, openTitles, ...input }] of cases.entries()) {
      const matches = report.checks[i].openMatches;
      if (!lookup) {
        if (matches.length) return false;
        (expect.decision === 'ALLOW' ? allow : deny).add(json(input));
        continue;
      }
      if (!openTitles || matches.length !== 1 || matches[0].title !== lookup.value) return false;
      if (matches[0].matches !== (expect.decision === 'DENY')) continue;
      (expect.decision === 'ALLOW' ? allow : deny).add(json({ input, other: openTitles.filter(value => value !== lookup.value).sort() }));
    }
    return lookup ? [...deny].some(value => allow.has(value)) : allow.size > 0 && deny.size > 0;
  }
  // Retained reports must never qualify arguments their original checks could not observe.
  if (write && (binding.harness === LEGACY_CHECK && Object.keys(write.args).some(key =>
    !['projectId', 'title', 'dueAt', 'parentTaskId', 'assigneeId'].includes(key))
    || !cases.some(c => c.expect !== null) || Object.hasOwn(write, 'when') && !cases.some(c => c.expect === null))) return false;
  if (hasLookupCases(binding.harness) || write && binding.harness === SHARED_CHECK) {
    const description = taskRuleDescription(JSON.parse(binding.artifact), binding.host, options);
    if (description.coverage !== 'complete') return false;
    const fields = description.action?.fields;
    if (write?.capability === 'tasks.update' && combinedUpdateChecks.includes(binding.harness)) {
      if (cases.some(c => !Object.hasOwn(c, 'sourceDueAt') || c.expect && sourceExpectation(c.expect) !== 'sourceAfter')
        || !cases.some(c => c.expect && updateChanges(c))) return false;
    } else if (write?.capability === 'tasks.update') {
      const due = dueChecks.includes(binding.harness) && !!fields?.dueAt;
      const tags = binding.harness === TAG_CHECK && fields?.addTag?.kind === 'literal';
      const key = tags ? 'sourceTags' : due ? 'sourceDueAt' : 'sourcePriority';
      if (!tags && !due && fields?.priority?.kind !== 'literal' || due && cases.some(c => !Object.hasOwn(c, key))
        || !cases.some(c => sourceExpectation(c.expect) === key && updateChanges(c))) return false;
    } else if (write && (fields?.projectId?.kind !== 'taskField'
      || fields.priority?.kind === 'taskField' && !cases.some(c => c.expect && c.priority !== 'normal')
      || fields.dueAt?.kind === 'taskField')) return false;
    if (hasLookupCases(binding.harness)) {
      const lookup = description.conditions.find(c => c.field === 'noOpenMatch' || c.field === 'openMatch');
      if (!completionReportMatches(binding, revisionId, report)) return false;
       if (description.when || options?.sourceComposition && description.conditions.some(c => c.negated)) {
        if (!report.checks.every(c => lookup ? c.openMatches.length === 1 && c.openMatches[0].title === lookup.title : c.openMatches.length === 0))
          return false;
        return decisiveExamples(binding, description, (_facts, i) => report.checks[i].openMatches[0].matches);
      }
      if (!lookup) return report.checks.every(c => c.openMatches.length === 0);
      if (!report.checks.every(c => c.openMatches.length === 1 && c.openMatches[0].title === lookup.title)) return false;
      const applies = new Set(), skips = new Set();
      const positive = lookup.field === 'openMatch';
      for (const [i, { id, expect, openTitles, ...source }] of cases.entries()) {
        const matched = report.checks[i].openMatches[0].matches;
        const facts = json({ source, otherTitles: openTitles.filter(title => title !== lookup.title).sort() });
        if (matched !== positive && !expect) skips.add(facts);
        if (matched === positive && expect && (!sourceExpectation(expect) || updateChanges(cases[i]))) applies.add(facts);
      }
      return [...applies].some(facts => skips.has(facts));
    }
  }
  // A read-only rule may only claim no effect. Do not infer that from a subset of example inputs.
  if (!write && (binding.returnedStatus?.literal !== 'NO_OP' || cases.some(c => c.expect !== null))) return false;
  return completionReportMatches(binding, revisionId, report);
}
