import { AppError } from './data.mjs';
import { sourceRepairDiagnostic } from './compiler.mjs';
import { prepareMiniApp } from '@keir/runtime-node/mini-app';
import { BEFORE_CREATE, BEFORE_COMPLETE, TASK_CREATED, TASK_HOOK, admissionModel, digest, json } from './extension-catalog.mjs';
import { COMPLETION_GATE_CHECK, CREATED_CHECK, CREATED_UPDATE_CHECK, COMPLETED_UPDATE_CHECK, GUARD_CHECK, TAG_CHECK, OWNED_CREATED_CHECK, OWNED_COMPLETED_CHECK,
  OWNED_CREATED_UPDATE_CHECK, OWNED_COMPLETED_UPDATE_CHECK,
  EXACT_CREATED_CHECK, EXACT_COMPLETED_CHECK, OWNED_GUARD_CHECK,
  EXACT_CREATED_CREATE_CHECK, EXACT_COMPLETED_CREATE_CHECK,
  EXACT_CREATED_LOOKUP_UPDATE_CHECK, EXACT_COMPLETED_LOOKUP_UPDATE_CHECK,
  ownedProjectCheck, completionCases, completionProofMatches, sharedHost,
  readCompletionManifest, scopedCompletionManifest } from './shared-completion-contract.mjs';
import { checkNativeTeamSequence, checkSharedCompletion } from './shared-completion.mjs';
import { createsOwnChild, TEAM_SEQUENCE_CHECK, teamSequenceMatches, teamSequencePlan } from './team-sequence-proof.mjs';
import { TEAM_CORE_BUSINESS_CHECK, teamBusinessCheck, businessSequenceMatches, businessSequencePlan, checkTeamBusinessSequence,
  compareTeamMiniApp, freezeMiniAppCases } from './team-business-proof.mjs';
import { taskRuleDescription } from './task-rule-description.mjs';

export const BUNDLE_MANIFEST = 'daymark.shared-task-bundle/1';
export const COMPOSED_MANIFEST = 'daymark.shared-task-bundle/2';
export const TEAM_GATE_MANIFEST = 'daymark.shared-task-bundle/3';
export const isTaskBundle = format => [BUNDLE_MANIFEST, COMPOSED_MANIFEST, TEAM_GATE_MANIFEST].includes(format);
const bundleCheck = 'daymark.shared-task-bundle-check/1';
const composedCheck = 'daymark.shared-task-bundle-check/2';
const teamGateCheck = 'daymark.shared-task-bundle-check/3';
export const CATALOG_CHECK = 'daymark.shared-task-bundle-check/4';
export const GROUPED_GUARD_LOOKUP_CHECK = 'daymark.shared-task-bundle-check/5';
export const PRIORITY_INEQUALITY_CHECK = 'daymark.shared-task-bundle-check/6';
export const AFTER_SAVE_PRIORITY_CHECK = 'daymark.shared-task-bundle-check/7';
export const TRIGGER_DUE_CHECK = 'daymark.shared-task-bundle-check/8';
export const GROUPED_OWNED_GUARD_CHECK = 'daymark.shared-task-bundle-check/10';
const priorityChecks = [PRIORITY_INEQUALITY_CHECK, AFTER_SAVE_PRIORITY_CHECK, TRIGGER_DUE_CHECK];
const groupedLookupChecks = [GROUPED_GUARD_LOOKUP_CHECK, ...priorityChecks];
const catalogChecks = [CATALOG_CHECK, ...groupedLookupChecks];
export const readTeamSequencePlan = (input, hooks) => teamSequencePlan(input, [teamGateCheck, ...catalogChecks], hooks);
export const readTeamBusinessPlan = (input, hooks, linked, harness, invalid) =>
  businessSequencePlan(input, [composedCheck, teamGateCheck, ...catalogChecks], hooks, linked, harness, invalid);
export const orderedTeamCheck = harness => harness === TEAM_SEQUENCE_CHECK || teamBusinessCheck(harness);
export function bundleDescriptionOptions({ format, harness }) {
  const groupedOwnedGuardLookup = harness === GROUPED_OWNED_GUARD_CHECK;
  const hookCheck = groupedOwnedGuardLookup ? TRIGGER_DUE_CHECK : harness;
  return {
    positiveSameProjectLookup: format === COMPOSED_MANIFEST || format === TEAM_GATE_MANIFEST,
    sourceComposition: catalogChecks.includes(hookCheck),
    groupedGuardLookup: groupedLookupChecks.includes(hookCheck),
    groupedOwnedGuardLookup,
    priorityInequality: priorityChecks.includes(hookCheck),
    afterSavePriorityInequality: [AFTER_SAVE_PRIORITY_CHECK, TRIGGER_DUE_CHECK].includes(hookCheck),
    triggerDuePresence: hookCheck === TRIGGER_DUE_CHECK,
  };
}
export const bundleHooks = Object.freeze([BEFORE_CREATE, TASK_CREATED, TASK_HOOK]);
export const allHooks = Object.freeze([BEFORE_CREATE, TASK_CREATED, BEFORE_COMPLETE, TASK_HOOK]);
export const presentHooks = manifest => allHooks.filter(hook => manifest.hooks[hook] !== null);
// Keep the existing Personal primary slot when present, so existing bundle items can be revised.
export const primaryHook = manifest => [TASK_HOOK, TASK_CREATED, BEFORE_CREATE].find(hook => manifest.hooks[hook] !== null);
export const harnessFor = hook => hook === BEFORE_CREATE ? GUARD_CHECK : hook === BEFORE_COMPLETE ? COMPLETION_GATE_CHECK : hook === TASK_CREATED ? CREATED_CHECK : TAG_CHECK;
function bindingHarness(hook, source, format) {
  if (format !== BUNDLE_MANIFEST) {
    try {
      const domain = JSON.parse(source)?.domain;
      if (hook === BEFORE_CREATE && domain?.id === 'daymark.shared-before-create.personal' && domain.version === '2') return OWNED_GUARD_CHECK;
      if ([TASK_CREATED, TASK_HOOK].includes(hook) && domain?.id === `daymark.personal-owned-projects.${hook.toLowerCase()}`) {
        if (domain.version === '1') return hook === TASK_CREATED ? OWNED_CREATED_CHECK : OWNED_COMPLETED_CHECK;
        if (domain.version === '2') return hook === TASK_CREATED ? OWNED_CREATED_UPDATE_CHECK : OWNED_COMPLETED_UPDATE_CHECK;
        if (domain.version === '3') return hook === TASK_CREATED ? EXACT_CREATED_CHECK : EXACT_COMPLETED_CHECK;
        if (domain.version === '4') return hook === TASK_CREATED ? EXACT_CREATED_CREATE_CHECK : EXACT_COMPLETED_CREATE_CHECK;
        if (domain.version === '5') return hook === TASK_CREATED ? EXACT_CREATED_LOOKUP_UPDATE_CHECK : EXACT_COMPLETED_LOOKUP_UPDATE_CHECK;
      }
      if (hook === TASK_CREATED && domain?.version === '2') return CREATED_UPDATE_CHECK;
      if (hook === TASK_HOOK && domain?.version === '6' && ['daymark.shared-task.personal', 'daymark.shared-task.team'].includes(domain.id))
        return COMPLETED_UPDATE_CHECK;
    } catch { /* Compiler validates source. */ }
  }
  return harnessFor(hook);
}
const unavailable = () => new AppError(503, 'The exact shared task revision is unavailable.');
const exactKeys = (value, keys) => value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const aggregateExamples = (format, harness) => format !== BUNDLE_MANIFEST
  && [CREATED_CHECK, CREATED_UPDATE_CHECK, TAG_CHECK, COMPLETED_UPDATE_CHECK].includes(harness);
export const TASK_BUNDLE_EXAMPLE_BYTES = 32000;
const examplesTooLarge = cases => Buffer.byteLength(json(cases)) > TASK_BUNDLE_EXAMPLE_BYTES;
function bundleCases(hook, cases, harness = harnessFor(hook), aggregate = false) {
  if (hook === BEFORE_CREATE || hook === BEFORE_COMPLETE || ownedProjectCheck(harness)) return completionCases(cases, harness);
  if (!Array.isArray(cases))
    throw new AppError(400, 'Choose a project for each lifecycle example.');
  const invalidProject = cases.findIndex(c => typeof c?.projectId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(c.projectId));
  if (invalidProject !== -1) throw Object.assign(new AppError(400, 'Choose a project for each lifecycle example.'),
    { casePath: `/${invalidProject}/projectId`, caseField: `/${invalidProject}/projectId`, caseHint: 'Use the exact project ID from discovery.' });
  const normalized = completionCases(cases.map(({ projectId, ...example }) => example), harness, aggregate);
  return normalized.map((c, i) => ({ ...c, projectId: cases[i].projectId }));
}

function composedInput(input, format) {
  if (!exactKeys(input, ['bindings', 'cases']) || !exactKeys(input.bindings, allHooks) || !exactKeys(input.cases, allHooks)
      || (format === TEAM_GATE_MANIFEST) !== (input.bindings.TaskBeforeComplete !== null))
    throw new AppError(400, 'Use the supported task hooks and mark unused bindings and examples null.');
  const hooks = allHooks.filter(hook => input.bindings[hook] !== null);
  if (!hooks.length || allHooks.some(hook => input.bindings[hook] === null ? input.cases[hook] !== null
    : typeof input.bindings[hook] !== 'string' || !input.bindings[hook].trim() || !input.bindings[hook].isWellFormed()
      || Buffer.byteLength(input.bindings[hook]) > 65536))
    throw new AppError(400, 'Supply source and independent examples for at least one supported hook.');
  return Object.fromEntries(hooks.map(hook => [hook, input.bindings[hook]]));
}

export function taskBundleOffer(input, format = BUNDLE_MANIFEST) {
  if (!isTaskBundle(format)) throw unavailable();
  if (format !== BUNDLE_MANIFEST) {
    const sources = composedInput(input, format), hooks = Object.keys(sources);
    const rawCases = Object.fromEntries(hooks.map(hook => [hook, input.cases[hook]]));
    if (examplesTooLarge(rawCases)) throw Object.assign(new AppError(400, 'The combined examples are too large.'), { examplePath: '/cases' });
    const cases = Object.fromEntries(hooks.map(hook => {
      const harness = bindingHarness(hook, sources[hook], format);
      try { return [hook, bundleCases(hook, rawCases[hook], harness, aggregateExamples(format, harness))]; }
      catch (error) {
        if (error instanceof AppError && error.status === 400) error.examplePath = `/cases/${hook}${error.casePath ?? ''}`;
        throw error;
      }
    }));
    return { sources, cases };
  }
  if (!exactKeys(input, ['bindings', 'cases']) || !exactKeys(input.bindings, [...bundleHooks, 'TaskBeforeComplete'])
      || input.bindings.TaskBeforeComplete !== null || !exactKeys(input.cases, bundleHooks)
      || bundleHooks.some(hook => typeof input.bindings[hook] !== 'string' || !input.bindings[hook].trim()
        || !input.bindings[hook].isWellFormed() || Buffer.byteLength(input.bindings[hook]) > 65536))
    throw new AppError(400, 'Supply the three supported bindings and separate examples for each.');
  const sources = Object.fromEntries(bundleHooks.map(hook => [hook, input.bindings[hook]]));
  const cases = Object.fromEntries(bundleHooks.map(hook => [hook, bundleCases(hook, input.cases[hook])]));
  if (examplesTooLarge(cases)) throw new AppError(400, 'The combined examples are too large.');
  return { sources, cases };
}

export async function compileTaskBundle(compiler, scope, subject, input, check, signal, format = BUNDLE_MANIFEST, harness,
    { wireBindings, plainStringFeedback } = {}, materializeCases, orderedSequence) {
  if (format === TEAM_GATE_MANIFEST && scope !== 'TEAM') throw unavailable();
  const prepared = materializeCases ? { sources: composedInput(input, format) } : taskBundleOffer(input, format);
  const { sources } = prepared, artifacts = {};
  for (const hook of Object.keys(sources)) {
    check();
    const harness = bindingHarness(hook, sources[hook], format);
    const definition = sharedHost(scope, harness);
    const result = await compiler.compile(Buffer.from(sources[hook]), { definition, signal });
    if (!result.artifact) throw Object.assign(new AppError(422, 'A binding in the shared task revision did not compile.'),
       result.diagnostics?.length ? { rejectedHook: hook,
         repairDiagnostic: sourceRepairDiagnostic(result.diagnostics[0], wireBindings?.[hook], definition, plainStringFeedback) } : {});
    artifacts[hook] = result.artifact;
  }
  check();
  const cases = materializeCases ? taskBundleOffer({ bindings: input.bindings, cases: materializeCases(artifacts) }, format).cases : prepared.cases;
  return { ...readTaskBundle(scope, subject, sources, artifacts, cases, undefined, format, harness, orderedSequence), sources, artifacts, cases };
}

// The outer identity covers the whole revision. Per-hook reports retain their own exact identities.
export function readTaskBundle(scope, subject, sources, artifacts, cases, expected, format = expected?.format ?? BUNDLE_MANIFEST,
    harness = expected?.harness ?? (format === TEAM_GATE_MANIFEST ? teamGateCheck : format === COMPOSED_MANIFEST ? composedCheck : bundleCheck), orderedSequence) {
  if (!isTaskBundle(format)) throw unavailable();
  const composed = format === COMPOSED_MANIFEST;
  const gate = format === TEAM_GATE_MANIFEST;
  const originalCheck = gate ? teamGateCheck : composed ? composedCheck : bundleCheck;
  const ordered = orderedTeamCheck(harness), business = teamBusinessCheck(harness);
  const groupedOwnedGuard = harness === GROUPED_OWNED_GUARD_CHECK;
  if (ordered ? scope !== 'TEAM' || (business ? !(composed || gate) : !gate) : orderedSequence !== undefined) throw unavailable();
  if (groupedOwnedGuard && (!composed || scope !== 'PERSONAL')) throw unavailable();
  if (!ordered && !groupedOwnedGuard && harness !== originalCheck && (!(composed || gate)
      || !catalogChecks.includes(harness))) throw unavailable();
  const present = composed || gate ? allHooks.filter(hook => sources && Object.hasOwn(sources, hook)) : bundleHooks;
  if (gate ? scope !== 'TEAM' || !present.includes(BEFORE_COMPLETE) : present.includes(BEFORE_COMPLETE)) throw unavailable();
  if (!present.length || !exactKeys(sources, present) || !exactKeys(artifacts, present) || !exactKeys(cases, present)
      || (composed || gate) && examplesTooLarge(cases)) throw unavailable();
  const bindings = {}, hooks = Object.fromEntries(allHooks.map(hook => [hook, null]));
  for (const hook of present) {
    const source = sources[hook], bytes = artifacts[hook];
    if (typeof source !== 'string' || !source.isWellFormed() || Buffer.byteLength(source) > 65536
        || !(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > 1048576) throw unavailable();
    const harness = bindingHarness(hook, source, format), aggregate = aggregateExamples(format, harness);
    const inputs = bundleCases(hook, cases[hook], harness, aggregate);
    if (scope === 'TEAM' && inputs.some(c => c.projectId !== subject)) throw unavailable();
    const local = hook === BEFORE_CREATE || hook === BEFORE_COMPLETE || ownedProjectCheck(harness) ? inputs : inputs.map(({ projectId, ...c }) => c);
    const fragment = scopedCompletionManifest(scope, subject, source, bytes, local, harness);
    bindings[hook] = { ...readCompletionManifest(scope, subject, fragment, source, bytes, local, aggregate),
      cases: inputs, exampleIdentity: digest(json(inputs)) };
    hooks[hook] = { ...fragment.hooks[hook], harness, caseDigest: fragment.caseDigest };
  }
  if (groupedOwnedGuard) {
    const guard = bindings[BEFORE_CREATE];
    if (guard?.harness !== OWNED_GUARD_CHECK || !taskRuleDescription(JSON.parse(guard.artifact), guard.host,
      bundleDescriptionOptions({ format, harness })).guard?.when) throw unavailable();
  }
  const linked = bindings[BEFORE_COMPLETE]?.usesLinkedTask;
  const sequence = business ? readTeamBusinessPlan(orderedSequence, hooks, linked, harness) : ordered ? readTeamSequencePlan(orderedSequence, hooks) : null;
  if (ordered) {
    const producer = bindings[TASK_CREATED];
    const options = bundleDescriptionOptions({ format, harness: sequence?.hookCheck });
    if (!sequence || !business && !linked || linked && (!producer
        || !createsOwnChild(taskRuleDescription(JSON.parse(producer.artifact), producer.host, options)))) throw unavailable();
  }
  const manifest = { format, scope, subject, harness, caseDigest: digest(json(cases)), hooks,
    ...(ordered && { sequenceDigest: digest(json(sequence)) }) };
  if (expected !== undefined && json(expected) !== json(manifest)) throw unavailable();
  let miniApp;
  if (harness === TEAM_CORE_BUSINESS_CHECK) {
    try {
      const manifestBytes = Buffer.from(json({ format: 'keir-mini-app/1',
        hooks: Object.fromEntries(present.map(hook => [hook, hooks[hook].artifactDigest])) }));
      const models = Object.fromEntries(present.map(hook => [hook, admissionModel(artifacts[hook], bindings[hook].host).boundModel]));
      const { bundleDigest } = prepareMiniApp(manifestBytes, artifacts, models);
      miniApp = { bundleDigest, cases: freezeMiniAppCases(bundleDigest, sequence) };
    } catch { throw unavailable(); }
  }
  return { manifest, bindings, executableIdentity: digest(json(manifest)), ...(ordered && { sequence }), ...(miniApp && { miniApp }) };
}

const miniAppPassed = evidence => !!evidence && evidence.cases.every(({ verdict }) => verdict.status === 'PASS');

function miniAppProofMatches(bundle, revisionId, report) {
  try {
    const exact = compareTeamMiniApp(bundle, revisionId, report.sequence);
    return miniAppPassed(exact) && json(exact) === json(report.miniApp);
  } catch { return false; }
}

export function bundleProofMatches(bundle, revisionId, report) {
  const present = presentHooks(bundle.manifest), legacy = bundle.manifest.format === BUNDLE_MANIFEST;
  const policy = bundle.sequence ? { ...bundle.manifest, harness: bundle.sequence.hookCheck } : bundle.manifest;
  return report?.harness === bundle.manifest.harness && report.revisionId === revisionId
    && report.caseDigest === bundle.manifest.caseDigest && report.executableIdentity === bundle.executableIdentity
    && exactKeys(report.reports, present) && report.passed === true
    && (bundle.manifest.harness !== TEAM_SEQUENCE_CHECK || teamSequenceMatches(bundle, revisionId, report.sequence))
    && (!teamBusinessCheck(bundle.manifest.harness) || businessSequenceMatches(bundle, revisionId, report.sequence))
    && (bundle.manifest.harness !== TEAM_CORE_BUSINESS_CHECK || miniAppProofMatches(bundle, revisionId, report))
    && (!legacy || bundle.bindings[TASK_CREATED].write?.capability === 'tasks.create' && !!bundle.bindings[TASK_HOOK].write)
    && (!bundle.bindings[BEFORE_COMPLETE]?.usesLinkedTask || bundle.bindings[TASK_CREATED]?.cases.some(c => c.expect?.linked))
    && present.every(hook => report.reports[hook]?.exampleIdentity === bundle.bindings[hook].exampleIdentity
       && completionProofMatches(bundle.bindings[hook], revisionId, report.reports[hook], bundleDescriptionOptions(policy)));
}

export async function checkTaskBundle(bundle, revisionId, actor, members, check, lease) {
  const reports = {}, present = presentHooks(bundle.manifest);
  const policy = bundle.sequence ? { ...bundle, manifest: { ...bundle.manifest, harness: bundle.sequence.hookCheck } } : bundle;
  for (const hook of present) reports[hook] = {
    ...await checkSharedCompletion(bundle.bindings[hook], revisionId, actor, members, check, policy),
    exampleIdentity: bundle.bindings[hook].exampleIdentity,
  };
  const sequence = teamBusinessCheck(bundle.manifest.harness) ? await checkTeamBusinessSequence(bundle, revisionId, check, lease)
    : bundle.manifest.harness === TEAM_SEQUENCE_CHECK ? await checkNativeTeamSequence(bundle, revisionId, check, lease) : null;
  const miniApp = bundle.miniApp && compareTeamMiniApp(bundle, revisionId, sequence);
  const report = { harness: bundle.manifest.harness, revisionId, executableIdentity: bundle.executableIdentity,
    caseDigest: bundle.manifest.caseDigest, reports,
    passed: present.every(hook => reports[hook].passed) && (sequence?.passed ?? true) && (!bundle.miniApp || miniAppPassed(miniApp)),
    ...(bundle.miniApp && { miniApp }),
    ...(sequence && { sequence }) };
  return { ...report, eligible: bundleProofMatches(bundle, revisionId, report) };
}

// Bundle rows are immutable. Recheck exact bytes, including presence, rather than admitting each artifact again on every native authority check.
export function cachedTaskBundle() {
  let last;
  return (scope, subject, sources, artifacts, cases, manifest, orderedSequence) => {
    const identity = digest(json({ scope, subject, manifest, sources, cases, orderedSequence,
      artifacts: Object.fromEntries(Object.entries(artifacts).map(([hook, bytes]) => [hook, digest(bytes)])) }));
    if (last?.identity !== identity) last = { identity, bundle: readTaskBundle(scope, subject, sources, artifacts, cases, manifest,
      undefined, undefined, orderedSequence) };
    return last.bundle;
  };
}

export function cachedBundleProof() {
  let last;
  return (bundle, revisionId, payload) => {
    const identity = digest(json([bundle.executableIdentity, revisionId, payload]));
    if (last?.identity !== identity) last = { identity, match: bundleProofMatches(bundle, revisionId, JSON.parse(payload)) };
    return last.match;
  };
}
