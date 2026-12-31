import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { compareMiniApp } from '@keir/runtime-node/mini-app';
import { isCollectionPreparationPin, isSharedPreparationPin } from '@keir/authoring/preparation-packet';
import { checkCollectionRows } from '@keir/authoring/review-collection';
import { linkWitness, observeHost, validInvocations, witnessesLink } from '@keir/authoring/verification';
import { AppError, normalizeCreate, openData, prepareSequenceTaskCreate, taskService, transaction } from './data.mjs';
import { BEFORE_COMPLETE, BEFORE_CREATE, TASK_CREATED, TASK_HOOK, digest, json } from './extension-catalog.mjs';
import { daymarkPublishedDefinition, TEAM_SAVE_THEN_CLEAR_DUE } from './feasibility-catalog.mjs';
import { admitPublishedMiniApp, PREPARED_MINI_APP, PreparationError } from './mini-app-preparation.mjs';
import { createTaskCreateGuard } from './task-create-guard.mjs';
import { CHECK_ADDED_AT, CHECK_COMPLETED_AT, createSharedCompletion, observeNativeTeamMiniApp } from './shared-completion.mjs';
import { PERSONAL_REVIEW, personalCollectionDeclaration, rankedCollectionDeclaration, preparePersonalReviewInvocation,
  validPersonalReviewResult, validPersonalReviewView, validRankingSettings } from './personal-review.mjs';
import { normalizeTaskTags } from './task-workflow-values.mjs';
import { personalReviewPreparationMatches } from './preparation-packet.mjs';

const record = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const taskCreate = {
  id: 'tasks.add',
  description: 'Attempt to add a task in the current Team project as the current user, including the native before-save decision.',
  entrypoints: [BEFORE_CREATE],
  input: record({
    title: { type: 'string', minLength: 1, maxLength: 120 },
    notes: { type: 'string', maxLength: 4000 },
    priority: { enum: ['low', 'normal', 'high'] },
    tags: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1 } },
    dueAt: { type: ['string', 'null'] },
  }),
  observation: record({ statusCode: { enum: [201, 422] }, taskSaved: { type: 'boolean' }, message: { type: 'string', maxLength: 256 } }),
};
export const teamMiniAppIsolation = Object.freeze({ initial: record({}), operations: [taskCreate] });
export const personalGuardIsolation = Object.freeze({ initial: teamMiniAppIsolation.initial, operations: [{
  ...taskCreate, description: 'Attempt to add a task in an isolated owned Personal project, including the native before-save decision.',
}] });
const eventFacts = record({
  status: { enum: ['OPEN', 'COMPLETED'] }, priority: taskCreate.input.properties.priority,
  tags: taskCreate.input.properties.tags, dueAt: { type: 'string' },
  effect: { enum: ['NONE', 'UPDATED', 'CREATED'] }, createdTitle: { type: 'string', maxLength: 120 },
});
// Either empty or complete, so an expectation cannot leave out a value that will be observed.
const createdDetails = extra => ({ anyOf: [record({}), record({
  notes: { type: 'string' }, tags: eventFacts.properties.tags, priority: eventFacts.properties.priority, dueAt: { type: 'string' }, ...extra,
})] });
const personalEventFacts = record({ ...eventFacts.properties, createdDetails: createdDetails() });
// Drafts saved earlier may lack these details. They stay readable, and their check already ran.
const readable = facts => ({ ...facts, properties: { ...facts.properties, createdDetails: { type: 'object' } } });
const taskSave = { id: 'tasks.save', entrypoints: [TASK_CREATED], input: taskCreate.input, observation: personalEventFacts,
  description: 'Save a task as its owner and settle its native after-save event. The action ID identifies the saved task for later completion. Facts describe the source after settlement and any confirmed effect. Use empty dueAt or createdTitle when absent, and an empty createdDetails object if no task was created.' };
const taskComplete = { id: 'tasks.complete', entrypoints: [TASK_HOOK], input: record({ savedStep: { type: 'string' } }),
  observation: personalEventFacts, description: 'Complete the task saved by the earlier action named by savedStep, then settle its native completion event. Facts describe the completed source and any confirmed effect. Use empty dueAt or createdTitle when absent, and an empty createdDetails object if no task was created.' };
export const personalMiniAppIsolation = Object.freeze({ initial: personalGuardIsolation.initial,
  operations: [...personalGuardIsolation.operations, taskSave, taskComplete] });
const reviewTask = {
  id: 'tasks.review', entrypoints: [PERSONAL_REVIEW],
  description: 'Evaluate one synthetic Personal task. For a hidden task, expect false with empty sectionId and reason. For a visible task, expect the exact section and reason.',
  input: record({
    projectId: { type: 'string', minLength: 1, maxLength: 128 },
    status: { enum: ['OPEN', 'COMPLETED'] }, tags: taskCreate.input.properties.tags,
    hasDueDate: { type: 'boolean' }, priority: taskCreate.input.properties.priority,
  }),
  observation: record({ visible: { type: 'boolean' },
    sectionId: { type: 'string', maxLength: 256 }, reason: { type: 'string', maxLength: 256 } }),
};
export const personalReviewIsolation = Object.freeze({ initial: personalGuardIsolation.initial, operations: [reviewTask] });
const dateKey = { type: ['integer', 'null'] };
const reviewCollectionTask = {
  ...reviewTask, id: personalCollectionDeclaration.operation,
  description: 'Evaluate one synthetic task in the collection. Its collection keys are host metadata, outside the rule. Use integer UTC epoch milliseconds for actual dates or null when missing. Group ID equals projectId. Priority ranks high 0, normal 1, low 2.',
  input: record({ ...reviewTask.input.properties, collection: record({
    group: record({ id: reviewTask.input.properties.projectId, label: { type: 'string', minLength: 1, maxLength: 120 } }),
    keys: record({ priority: { type: 'integer', minimum: 0, maximum: 2 }, title: taskCreate.input.properties.title,
      dueAt: dateKey, completedAt: dateKey }),
  }) }),
};
export const personalCollectionIsolation = Object.freeze({ ...personalReviewIsolation,
  operations: [...personalReviewIsolation.operations, reviewCollectionTask], collection: personalCollectionDeclaration });
const rankedObservation = record({ ...reviewTask.observation.properties, clientRank: { enum: ['0', '1'] } });
export const rankedCollectionIsolation = Object.freeze({ ...personalReviewIsolation,
  operations: [reviewTask, { ...reviewCollectionTask, observation: { ...rankedObservation, required: reviewTask.observation.required } }],
  collection: rankedCollectionDeclaration });
const teamEventFacts = record({ ...eventFacts.properties,
  status: { enum: ['OPEN', 'COMPLETED', 'NOT_SAVED'] }, statusCode: { enum: [200, 201, 403, 422] },
  message: taskCreate.observation.properties.message, linked: { type: 'boolean' },
  createdDetails: createdDetails({ assigneeId: { type: 'string' } }),
});
const teamSave = { ...taskSave, entrypoints: [BEFORE_CREATE, TASK_CREATED], observation: teamEventFacts,
  description: 'Save in the isolated Team project and settle the native after-save event. The action ID identifies the saved task. Use empty dueAt or createdTitle when absent, and an empty createdDetails object if no task was created.' };
const withMember = schema => ({ ...schema, properties: { ...schema.properties, by: { type: 'string', minLength: 1, maxLength: 128 } } });
const teamComplete = { ...taskComplete, input: withMember(taskComplete.input), entrypoints: [BEFORE_COMPLETE, TASK_HOOK], observation: teamEventFacts,
  description: 'Complete a previously saved task by its action ID, or a confirmed linked task by appending .child, or a completion follow-up by appending .followup. Use empty dueAt or createdTitle when absent.' };
export const teamEventIsolation = Object.freeze({ initial: teamMiniAppIsolation.initial,
  operations: [{ ...taskCreate, description: `${taskCreate.description} Use only for rules with the before-save hook alone.` },
    { ...teamSave, input: withMember(teamSave.input) }, teamComplete],
  actorSelection: 'For tasks.save or tasks.complete, omit by to act as the current admin or specify an exact ID from members.' });
export const teamNestedProofVersion = 3;
const saveAndClearDue = { ...teamEventIsolation.operations[1], id: TEAM_SAVE_THEN_CLEAR_DUE,
  input: withMember(record({ ...teamSave.input.properties, dueAt: { type: 'string', minLength: 1 } })),
  description: 'Save a dated task, then have its creator remove the date before settling the after-save event. Use empty dueAt for the saved task if the rule does not set it again.' };
const teamSaveOperation = operation => operation === teamSave.id || operation === TEAM_SAVE_THEN_CLEAR_DUE;
export const teamNestedIsolation = Object.freeze({ ...teamEventIsolation, operations: [...teamEventIsolation.operations, saveAndClearDue].map(operation => {
  if (operation.id === taskCreate.id) return operation;
  const from = teamSaveOperation(operation.id) ? TASK_CREATED : TASK_HOOK;
  return { ...operation,
    entrypoints: operation.entrypoints.includes(BEFORE_CREATE) ? operation.entrypoints : [...operation.entrypoints, BEFORE_CREATE],
    nestedInvocation: { version: 1, from, capability: 'tasks.create', to: BEFORE_CREATE } };
}) });
export const usesSaveThenClearDue = cases => cases.some(({ actions }) => actions.some(({ operation }) => operation === TEAM_SAVE_THEN_CLEAR_DUE));
export const TEAM_ACTION_BYTES = 40960;
// Approval and activation use host-generated UUIDs; activation has the larger envelope.
const uuid = '00000000-0000-4000-8000-000000000000';
export function validateTeamMiniAppSize(cases, base) {
  // Confirm stores these canonical cases in team_evidence.cases.
  if (Buffer.byteLength(json(cases)) > 32768) throw new PreparationError('CANDIDATE_TOO_LARGE', '/cases');
  const action = { kind: 'activations', operationId: uuid, revisionId: uuid, evidenceId: uuid, approvalId: uuid,
    expectedDraftVersion: base.draftVersion + 1, expectedSelectionGeneration: base.generation,
    expectedSelectionRevisionId: base.selectionRevisionId, cases };
  if (Buffer.byteLength(json(action)) > TEAM_ACTION_BYTES) throw new PreparationError('CANDIDATE_TOO_LARGE', '/cases');
}

export function validateTeamMiniAppPlan(programs, cases, base, members) {
  if (hasEventHooks(programs)) validateEventPlan(programs, cases, true, members);
  else for (const [index, scenario] of cases.entries()) validateTeamMiniAppCase(scenario, programs, index);
  validateTeamMiniAppSize(cases, base);
}

const hasSaveContrast = rows => {
  const codes = rows.map(({ facts }) => facts.statusCode);
  return codes.includes(201) && codes.includes(422);
};
const ajv = new Ajv();
const validInitial = ajv.compile(teamMiniAppIsolation.initial);
const validArgs = ajv.compile(taskCreate.input);
const validFacts = ajv.compile(taskCreate.observation);
const validEventFacts = ajv.compile({ ...readable(personalEventFacts), required: eventFacts.required });
const validTeamEventFacts = ajv.compile(readable(teamEventFacts));
const validReviewInput = ajv.compile(reviewTask.input);
const validCollectionReviewInput = ajv.compile(reviewCollectionTask.input);
const validReviewObservation = ajv.compile(reviewTask.observation);
const validRankedObservation = ajv.compile(rankedObservation);

const hasEventHooks = programs => programs.some(({ entrypoint }) => entrypoint !== BEFORE_CREATE);
export function validatePersonalMiniAppPlan(programs, cases, view) {
  if (programs.some(({ entrypoint }) => entrypoint === PERSONAL_REVIEW)) {
    if (programs.length !== 1) throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/programs');
    const order = view?.collection?.order;
    const ranked = Array.isArray(order) && order.some(key => key?.field === 'clientRank');
    if (!validPersonalReviewView(view, ranked)) throw new PreparationError('TYPE_MISMATCH', '/view');
    const sectionIds = new Set(view.sections.map(({ id }) => id));
    for (const [index, scenario] of cases.entries()) validatePersonalReviewCase(scenario, index, view, sectionIds, ranked);
    return;
  }
  if (view != null) throw new PreparationError('TYPE_MISMATCH', '/view');
  if (!hasEventHooks(programs)) {
    for (const [index, scenario] of cases.entries()) validateTeamMiniAppCase(scenario, programs, index);
    return;
  }
  validateEventPlan(programs, cases, false);
}

function validReviewArgs(args) {
  if (!validReviewInput(args) || !args.projectId.isWellFormed()) return false;
  try { return json(normalizeTaskTags(args.tags)) === json(args.tags); }
  catch { return false; }
}

function collectionReviewArgs(args) {
  if (!validCollectionReviewInput(args)) return false;
  const { collection: { group, keys }, ...input } = args;
  return validReviewArgs(input) && group.id === input.projectId && group.label.isWellFormed() && !!group.label.trim()
    && keys.title.isWellFormed() && keys.priority === ['high', 'normal', 'low'].indexOf(input.priority)
    && input.hasDueDate === (keys.dueAt !== null) && (input.status === 'COMPLETED' || keys.completedAt === null)
    && [keys.dueAt, keys.completedAt].every(value => value === null || Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15);
}

function validatePersonalReviewCase(scenario, index, view, sectionIds, ranked) {
  const { initial, actions, expected } = scenario;
  const path = `/cases/${index}`;
  if (!validInitial(initial)) throw new PreparationError('INITIAL_STATE_UNSUPPORTED', `${path}/initial`);
  if (!actions.length || actions.length !== expected.length) throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', `${path}/actions`);
  for (const [step, { id, operation, args }] of actions.entries()) {
    if (operation !== (view.collection ? reviewCollectionTask.id : reviewTask.id))
      throw new PreparationError('OPERATION_NOT_AVAILABLE', `${path}/actions/${step}/operation`);
    if (!(view.collection ? collectionReviewArgs(args) : validReviewArgs(args)))
      throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${step}/args`);
    const row = expected[step];
    if (row?.step !== id || Object.keys(row).length !== 2 || !validPersonalReviewResult(row.facts, ranked)
        || row.facts.visible && !sectionIds.has(row.facts.sectionId))
      throw new PreparationError('TYPE_MISMATCH', `${path}/expected/${step}/facts`);
  }
  if (view.collection) {
    const rows = expected.map(({ step, facts }) => ({ step, state: 'KNOWN', facts }));
    if (checkCollectionRows(view, ranked ? rankedCollectionDeclaration : personalCollectionDeclaration, scenario, rows) !== 'PASS')
      throw new PreparationError('CASE_EXPECTATIONS_INVALID', `${path}/collectionExpected`);
  }
}
function validateEventPlan(programs, cases, team, members, nested = team) {
  if (team && members?.length > 32) throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/cases');
  const hooks = programs.map(({ entrypoint }) => entrypoint);
  const operations = team ? [teamSave, teamComplete, ...(nested && hooks.includes(TASK_CREATED) ? [saveAndClearDue] : [])] : [taskSave, taskComplete];
  if (hooks.some(hook => !operations.some(op => op.entrypoints.includes(hook))) || new Set(hooks).size !== hooks.length)
    throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/programs');
  const covered = new Set();
  for (const [index, { initial, actions, expected }] of cases.entries()) {
    const path = `/cases/${index}`;
    if (!validInitial(initial)) throw new PreparationError('INITIAL_STATE_UNSUPPORTED', `${path}/initial`);
    const saved = new Set();
    for (const [step, { id, operation, args }] of actions.entries()) {
      if (!operations.some(op => op.id === operation)) throw new PreparationError('OPERATION_NOT_AVAILABLE', `${path}/actions/${step}/operation`);
      const { by, ...fields } = args;
      if (Object.hasOwn(args, 'by') && (!team || typeof by !== 'string' || members && !members.some(member => member.id === by)))
        throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${step}/args/by`);
      if (teamSaveOperation(operation) && validArgs(fields) && (operation !== TEAM_SAVE_THEN_CLEAR_DUE || typeof fields.dueAt === 'string' && fields.dueAt)
          && (!team || !/\.(?:child|followup)$/.test(id))) {
        try { normalizeCreate({ ...fields, projectId: 'validation' }); }
        catch { throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${step}/args`); }
        saved.add(id);
      } else if (operation === taskComplete.id && Object.keys(fields).length === 1 && typeof fields.savedStep === 'string'
          && saved.has(team ? fields.savedStep.replace(/\.(?:child|followup)$/, '') : fields.savedStep)) {
        if (!team) saved.delete(fields.savedStep);
      } else throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${step}`);
      if (!(team ? validTeamEventFacts : validEventFacts)(expected[step]?.facts))
        throw new PreparationError('TYPE_MISMATCH', `${path}/expected/${step}/facts`);
      for (const hook of operations.find(op => op.id === operation).entrypoints) covered.add(hook);
    }
  }
  if (!hooks.every(hook => covered.has(hook)))
    throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/cases');
}

export function validateTeamMiniAppCase(scenario, programs, index) {
  const path = `/cases/${index}`;
  if (!validInitial(scenario.initial)) throw new PreparationError('INITIAL_STATE_UNSUPPORTED', `${path}/initial`);
  if (programs.some(({ entrypoint }) => !taskCreate.entrypoints.includes(entrypoint)))
    throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', `${path}/actions`);
  for (const [step, action] of scenario.actions.entries()) {
    if (action.operation !== taskCreate.id) throw new PreparationError('OPERATION_NOT_AVAILABLE', `${path}/actions/${step}/operation`);
    if (!validArgs(action.args))
      throw new PreparationError('TYPE_MISMATCH', `${path}/actions/${step}/args${validArgs.errors[0].instancePath}`);
    try { normalizeCreate({ ...action.args, projectId: 'validation' }); }
    catch (error) {
      if (!(error instanceof AppError) || error.status !== 400) throw error;
      throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${step}/args`);
    }
    if (!validFacts(scenario.expected[step].facts))
      throw new PreparationError('TYPE_MISMATCH', `${path}/expected/${step}/facts${validFacts.errors[0].instancePath}`);
  }
}

export function readTeamMiniApp(projectId, source, artifacts, savedManifest, adapter) {
  return readMiniApp('TEAM', projectId, source, artifacts, savedManifest, adapter);
}

export function readPersonalMiniApp(extensionId, source, artifacts, savedManifest) {
  return readMiniApp('PERSONAL', extensionId, source, artifacts, savedManifest);
}

export function preparedPersonalPins(miniApp, hook, approvedEvidenceId) {
  return { ...miniApp.bindings[hook].host.pins, format: PREPARED_MINI_APP, manifestDigest: miniApp.executableIdentity,
    artifactDigest: miniApp.hooks[hook], suiteDigest: miniApp.manifest.caseDigest,
    ...(miniApp.bindings[TASK_CREATED] && miniApp.bindings[TASK_HOOK] && { lifetimeCompletion: true }),
    ...(approvedEvidenceId !== undefined && { approvedEvidenceId }) };
}

function readMiniApp(scope, subject, source, artifacts, savedManifest, adapter) {
  const { programs, cases, view } = source;
  const hostId = source.parameters?.hostId;
  if (hostId !== undefined && hostId !== adapter?.id) throw new PreparationError('HOST_UNAVAILABLE', '/programs');
  if (source.parameters?.kind !== PREPARED_MINI_APP || !Array.isArray(programs) || !programs.length
      || !Array.isArray(cases) || cases.length < 1 || cases.length > 16)
    throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/cases');
  const nestedProof = source.proofVersion === teamNestedProofVersion && scope === 'TEAM' && !hostId && hasEventHooks(programs);
  const target = `${scope}:${subject}`;
  if (scope === 'PERSONAL') validatePersonalMiniAppPlan(programs, cases, view);
  else if (!hostId && hasEventHooks(programs)) validateEventPlan(programs, cases, true, undefined, nestedProof);
  else if (!hostId) for (const [index, scenario] of cases.entries()) validateTeamMiniAppCase(scenario, programs, index);
  const bytes = Object.fromEntries(Object.entries(artifacts).map(([hook, artifact]) => [hook, Buffer.from(artifact, 'utf8')]));
  const resolveDefinition = hostId ? (model, entrypoint) => adapter.resolveDefinition({ target, model, entrypoint })
    : (model, hook) => daymarkPublishedDefinition(target, model, hook);
  const miniApp = admitPublishedMiniApp(programs, bytes, resolveDefinition, !!hostId, source.params);
  const { configDigest } = miniApp;
  const ranked = miniApp.bindings[PERSONAL_REVIEW]?.host.pins.modelRef.format === 'keir-dcm/6';
  if (ranked && !validPersonalReviewView(view, true)) throw new PreparationError('INVALID_EVALUATION_VIEW', '/view');
  if (ranked) {
    const { excludedProjects, ...criteria } = miniApp.params;
    if (!validRankingSettings(criteria)) throw new PreparationError('SETTINGS_INVALID', '/params');
  }
  const collectionDeclaration = ranked ? rankedCollectionDeclaration : personalCollectionDeclaration;
  const versionedProof = Object.hasOwn(source, 'proofVersion');
  if (versionedProof && source.proofVersion !== 2 && !nestedProof) throw new PreparationError('ARTIFACT_MISMATCH', '/programs');
  if (view && !personalReviewPreparationMatches(source, configDigest !== undefined, ranked))
    throw new PreparationError('ARTIFACT_MISMATCH', '/preparation');
  const manifest = { format: PREPARED_MINI_APP, harness: PREPARED_MINI_APP, scope, subject,
     ...(hostId && { hostId }),
     ...(configDigest !== undefined && { configDigest }),
     sourceDigest: digest(json(source)), bundleDigest: miniApp.bundleDigest, caseDigest: digest(json(cases)),
     ...(view?.collection && { collectionFieldsDigest: digest(json(collectionDeclaration)) }),
     hooks: Object.fromEntries(Object.entries(miniApp.hooks).map(([hook, artifactDigest]) => [hook, { artifactDigest,
       ...(scope === 'TEAM' && !hostId && versionedProof && { definitionId: miniApp.bindings[hook].host.pins.definitionId }),
     }])) };
  if (savedManifest && json(savedManifest) !== json(manifest)) throw new PreparationError('ARTIFACT_MISMATCH', '/programs');
  for (const binding of Object.values(miniApp.bindings)) binding.manifest = manifest;
  return { ...miniApp, manifest, executableIdentity: digest(json(manifest)), cases, ...(view && { view }),
    ...(ranked && { ranked }),
    ...(nestedProof && { nestedProof }),
    ...(isSharedPreparationPin(source.preparation) && programs.length > 1 && { dependencies: source.review?.dependencies ?? null }),
    // Preserve both the scalar-base correction marker and already-saved per-hook proofs.
    requiresInvocations: versionedProof || scope === 'PERSONAL' && !!source.selectionBase
      && !Object.hasOwn(source.selectionBase, 'generation') };
}

function verdicts(bundle, observations) {
  return bundle.cases.map((scenario, index) => {
    const identity = { bundleDigest: bundle.bundleDigest, caseDigest: digest(json(scenario)) };
    const observed = observations[index];
    if (observed?.caseDigest !== identity.caseDigest) return { status: 'REJECT' };
     const outcome = compareMiniApp({ ...identity, rows: scenario.expected }, { ...identity, rows: observed.rows });
     if (!bundle.view?.collection || bundle.altered || outcome.status !== 'PASS') return outcome;
     const status = checkCollectionRows(bundle.view, bundle.ranked ? rankedCollectionDeclaration : personalCollectionDeclaration, scenario, observed.rows);
     return status === 'PASS' ? outcome : { ...outcome, status };
  });
}

const invocationDigest = (bundle, { caseDigest, invocations }) =>
  digest(json({ executableIdentity: bundle.executableIdentity, caseDigest, invocations }));
const usesPersonalReview = bundle => bundle.manifest.scope === 'PERSONAL' && !!bundle.bindings[PERSONAL_REVIEW];
const usesPersonalEvents = bundle => bundle.manifest.scope === 'PERSONAL' && !bundle.bindings[BEFORE_CREATE] && !usesPersonalReview(bundle);
const usesTeamEvents = bundle => bundle.manifest.scope === 'TEAM' && !bundle.manifest.hostId
  && Object.keys(bundle.bindings).some(hook => hook !== BEFORE_CREATE);
const teamProofIsolation = bundle => bundle.nestedProof ? teamNestedIsolation : teamEventIsolation;
const nativeEvidenceDigest = (bundle, { caseDigest, nativeEvents }) =>
  digest(json({ executableIdentity: bundle.executableIdentity, caseDigest, nativeEvents }));
const eventId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

function validNativeEvents(bundle, item) {
  const { nativeEvents, invocations, rows } = item;
  const eventInvocations = invocations.filter(({ entrypoint }) => [TASK_CREATED, TASK_HOOK].includes(entrypoint));
  if (!Array.isArray(nativeEvents) || nativeEvents.length !== eventInvocations.length
      || item.nativeEvidenceDigest !== nativeEvidenceDigest(bundle, item)) return false;
  if (bundle.nestedProof && invocations.some(({ step, nested }) => nested
      && (!nativeEvents.some(event => event?.step === step && event.entrypoint === nested.from && event.receiptDigest)
        || !rows.some(row => row.step === step && row.state === 'KNOWN' && row.facts.effect === 'CREATED')))) return false;
  const seen = new Set();
  return nativeEvents.every((entry, index) => {
    if (!entry || Object.keys(entry).length !== 6) return false;
    const { step, entrypoint, id, originalKey, revisionId, receiptDigest } = entry;
    const observed = rows.find(row => row.step === step);
    if (step !== eventInvocations[index].step || entrypoint !== eventInvocations[index].entrypoint
        || ![id, originalKey, revisionId].every(eventId) || seen.has(id) || !observed) return false;
    seen.add(id);
    if (!(receiptDigest === null || typeof receiptDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(receiptDigest))) return false;
    return observed.state !== 'KNOWN' || (observed.facts.effect === 'NONE') === (receiptDigest === null);
  });
}

export function miniAppReportMatches(bundle, report) {
  const personal = usesPersonalEvents(bundle), team = usesTeamEvents(bundle), review = usesPersonalReview(bundle);
  const validObservation = review ? bundle.ranked ? validRankedObservation : validReviewObservation
    : personal ? validEventFacts : team ? validTeamEventFacts : validFacts;
   const isolation = review ? (bundle.view?.collection ? personalCollectionIsolation : personalReviewIsolation)
     : bundle.manifest.scope === 'PERSONAL' ? personalMiniAppIsolation
    : bundle.manifest.hostId ? undefined : team ? teamProofIsolation(bundle) : teamMiniAppIsolation;
  if (report?.executableIdentity !== bundle.executableIdentity
      || !Array.isArray(report.cases) || report.cases.length !== bundle.cases.length
       || report.cases.some(item => !Array.isArray(item?.rows)
         || !bundle.manifest.hostId && item.rows.some(row => row?.state === 'KNOWN' && !validObservation(row.facts)))) return false;
  if (report.cases.some((item, index) =>
     (personal || team || review || bundle.requiresInvocations || item.invocations !== undefined || item.invocationDigest !== undefined)
     && (!validInvocations(bundle, bundle.cases[index].actions, item.invocations, isolation)
       || item.invocationDigest !== invocationDigest(bundle, item)
       || review && item.invocations.length !== bundle.cases[index].actions.length
      || (personal || team) && !validNativeEvents(bundle, item)))) return false;
  const outcomes = verdicts(bundle, report.cases);
  return outcomes.every(result => result.status !== 'REJECT') && json(outcomes) === json(report.outcomes)
    && report.passed === outcomes.every(result => result.status === 'PASS');
}

function verifiedDependencies(bundle, report, isolation) {
  if (bundle.dependencies === undefined) return true;
  if (!Array.isArray(bundle.dependencies) || !bundle.dependencies.length) return false;
  return bundle.dependencies.every(row => {
    if (!Array.isArray(row?.links)) return false;
    if (row.mode === 'independent') return row.links.length === 0;
       return row.mode === 'linked' && !!isolation && row.links.length > 0 && row.links.every(link => {
      const from = link?.from?.hook, to = link?.to?.hook;
      if (!Object.hasOwn(bundle.bindings, from) || !Object.hasOwn(bundle.bindings, to) || from === to) return false;
      if (usesTeamEvents(bundle) && !bundle.nestedProof && linkWitness(link, teamNestedIsolation).writeStep !== undefined) return false;
      const index = bundle.cases.findIndex(({ id }) => id === link.example);
      return index >= 0 && report.outcomes[index].status === 'PASS'
        && witnessesLink(linkWitness(link, isolation), bundle.cases[index], report.cases[index].invocations, isolation);
    });
  });
}

// New Daymark decisions need checked coverage. Historical evidence and runtime pins have their own readers.
export function completeNativeExamples(source, manifest) {
  if (manifest.hostId) return true;
  const gaps = source.review?.gaps;
   return gaps === undefined ? !isSharedPreparationPin(source.preparation) && !isCollectionPreparationPin(source.preparation)
     : Array.isArray(gaps) && gaps.length === 0;
}

export function miniAppEligible(bundle, report, isolation = usesPersonalEvents(bundle) ? personalMiniAppIsolation
  : usesTeamEvents(bundle) ? teamProofIsolation(bundle) : undefined) {
  return report?.passed === true && miniAppReportMatches(bundle, report) && verifiedDependencies(bundle, report, isolation)
    && (usesPersonalEvents(bundle) || usesTeamEvents(bundle) || usesPersonalReview(bundle) || bundle.requiresInvocations || bundle.manifest.hostId
      || report.cases.some(item => item.invocations !== undefined)
      ? Object.keys(bundle.bindings).every(hook => report.cases.some(item =>
        item.invocations?.some(({ entrypoint }) => entrypoint === hook)))
      : hasSaveContrast(report.cases.flatMap(({ rows }) => rows)));
}

export async function checkMiniApp(bundle, actor, check, signal, adapter, isolation) {
  const cases = [];
  for (const scenario of bundle.cases) {
    const caseDigest = digest(json(scenario));
    const observed = await observePreparedCase(bundle, { actor, initial: scenario.initial, actions: scenario.actions, caseDigest, check, signal, isolation }, adapter);
    cases.push({ caseDigest, rows: observed.rows, ...(observed.invocations && {
      invocations: observed.invocations, invocationDigest: invocationDigest(bundle, observed),
    }), ...(observed.nativeEvents && { nativeEvents: observed.nativeEvents, nativeEvidenceDigest: nativeEvidenceDigest(bundle, observed) }) });
  }
  const outcomes = verdicts(bundle, cases);
  const passed = outcomes.every(result => result.status === 'PASS');
  return { executableIdentity: bundle.executableIdentity, cases, outcomes, passed };
}

export async function observePreparedCase(bundle, { actor, initial, actions, caseDigest, check, signal, isolation }, adapter) {
  check();
  if (bundle.manifest.hostId) {
    return observeHost(bundle, { actor, target: `TEAM:${bundle.manifest.subject}`, host: adapter,
      initial, actions, caseDigest, check, signal, isolation });
  }
  if (usesTeamEvents(bundle)) return observeTeamEventCase(bundle, { actor, actions, caseDigest, check, signal, members: isolation?.members });
  if (usesPersonalReview(bundle)) return observePersonalReviewCase(bundle, { actions, caseDigest, check, signal });
  if (usesPersonalEvents(bundle)) return observePersonalEventCase(bundle, { actor, actions, caseDigest, check, signal });
  const invocations = bundle.manifest.scope === 'PERSONAL' || bundle.requiresInvocations ? [] : undefined;
  const rows = await observeTaskCreateCase({ binding: bundle.bindings[BEFORE_CREATE], actor, invocations,
    scope: bundle.manifest.scope, projectId: bundle.manifest.scope === 'TEAM' ? bundle.manifest.subject : 'example-personal-project',
    actions, check, signal, exampleClock: bundle.exampleClock });
  return { bundleDigest: bundle.bundleDigest, caseDigest, rows, ...(invocations && { invocations }) };
}

async function observePersonalReviewCase(bundle, { actions, caseDigest, check, signal }) {
  const { artifact, host } = bundle.bindings[PERSONAL_REVIEW];
  const invoke = preparePersonalReviewInvocation(artifact, { model: host.dcmBytes, params: bundle.params });
  const clock = { nowMs: () => Math.floor(performance.now()) };
  const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
  const rows = [], invocations = [];
  for (const { id: step, operation, args } of actions) {
    signal?.throwIfAborted();
    check();
     if (operation !== (bundle.view.collection ? reviewCollectionTask.id : reviewTask.id)
         || !(bundle.view.collection ? collectionReviewArgs(args) : validReviewArgs(args)))
       throw new PreparationError('OPERATION_ARGUMENTS_INVALID', '/cases');
    const { collection, ...input } = args;
    if (bundle.ranked) input.title = collection.keys.title;
     let observed;
     try { observed = await invoke(randomUUID(), input, deadline, signal); }
    catch { /* A failed or unavailable invocation cannot supply observations. */ }
    signal?.throwIfAborted();
    check();
    const witness = observed?.configDigest;
    invocations.push({ step, entrypoint: PERSONAL_REVIEW, ...(witness !== undefined && { configDigest: witness }) });
    const facts = witness === bundle.configDigest ? observed?.result : undefined;
    rows.push(facts ? { step, state: 'KNOWN', facts } : { step, state: 'UNKNOWN' });
  }
  return { bundleDigest: bundle.bundleDigest, caseDigest, rows, invocations };
}

// This adapter accepts only a verified pinned binding. It never installs a
// rule or uses a live selection, and it does not inspect expected outcomes.
export function observeTeamMiniAppCase(input) {
  return observeTaskCreateCase({ ...input, scope: 'TEAM' });
}

async function observeTeamEventCase(bundle, { actor, actions, caseDigest, check, signal, members }) {
  const scenario = { id: caseDigest, actors: [{ userId: actor, id: actor, role: 'ADMIN' },
    ...(members ?? []).filter(member => member.id !== actor).map(({ id, role }) => ({ userId: id, id, role }))],
    actions: actions.map(({ id, operation, args: { by, ...fields } }) => teamSaveOperation(operation)
      ? { op: 'create', ref: id, actor: by ?? actor, ...fields, ...(operation === TEAM_SAVE_THEN_CLEAR_DUE && { clearDueBeforeEvent: true }) }
      : { op: 'complete', ref: fields.savedStep, actor: by ?? actor }) };
  const observed = await observeNativeTeamMiniApp(bundle, scenario, check, signal);
  const invocations = [], nativeEvents = [];
  const rows = actions.map(({ id: step }, index) => {
    const item = observed[index];
    if (!item || item.human.statusCode === 503) return { step, state: 'UNKNOWN' };
    if (item.guardInvoked) invocations.push({ step, entrypoint: BEFORE_CREATE });
    if (item.gateInvoked) invocations.push({ step, entrypoint: BEFORE_COMPLETE });
    if (item.capture.kind === 'settled') {
      const { hook: entrypoint, eventId: id, originalKey } = item.capture;
      invocations.push({ step, entrypoint });
      nativeEvents.push({ step, entrypoint, id, originalKey, revisionId: item.revisionId,
        receiptDigest: item.receipt ? digest(json(item.receipt)) : null });
      if (item.childSaveStep) invocations.push({ step, entrypoint: BEFORE_CREATE, nested: { from: entrypoint, writeStep: item.childSaveStep } });
    }
    return { step, state: 'KNOWN', facts: {
      status: item.human.status === 'not-created' ? 'NOT_SAVED' : item.human.status.toUpperCase(),
      statusCode: item.human.statusCode, message: item.human.message,
      priority: item.task?.priority ?? scenario.actions[index].priority,
      tags: item.task?.tags ?? scenario.actions[index].tags, dueAt: item.task?.dueAt ?? '',
      effect: { none: 'NONE', update: 'UPDATED', create: 'CREATED' }[item.effect.kind],
      createdTitle: item.effect.title ?? '', linked: item.effect.linked === true,
      createdDetails: item.effect.kind === 'create' ? { notes: item.effect.notes, priority: item.effect.priority,
        tags: item.effect.tags, dueAt: item.effect.dueAt ?? '', assigneeId: item.effect.assigneeId ?? '' } : {},
    } };
  });
  return { bundleDigest: bundle.bundleDigest, caseDigest, rows, invocations, nativeEvents };
}

// Scripted Send fixtures may supply a clock for the isolated native operations.
const exampleDeadline = clock => clock && { clock: { nowMs: clock }, expiresAtMs: clock() + 1000 };

async function observePersonalEventCase(bundle, { actor, actions, caseDigest, check, signal }) {
  const db = openData(':memory:', { seed: false });
  const guard = createTaskCreateGuard({ db, commitReserveMs: 100 });
  const projectId = 'example-personal-project', itemId = bundle.manifest.subject, revisionId = randomUUID();
  const hooks = Object.keys(bundle.bindings), paired = hooks.length === 2;
  const pins = Object.fromEntries(hooks.map(hook => [hook, preparedPersonalPins(bundle, hook)]));
  const authority = () => { signal?.throwIfAborted(); check(); return actor; };
  function exact(row) {
    authority();
    const saved = pins[row.hook_id], expected = saved && row.hook_id === TASK_CREATED && paired
      ? [json(saved), json({ ...saved, completionPin: true })] : [json(saved)];
    if (row.owner_id !== actor || row.item_id !== itemId || row.revision_id !== revisionId
        || row.revoked_at !== null || !expected.includes(row.pins)) throw new AppError(409, 'The staged Personal event changed.');
    return bundle;
  }
  try {
    authority();
    transaction(db, () => {
      db.prepare('INSERT INTO users VALUES (?,?)').run(actor, 'Example actor');
      const at = CHECK_ADDED_AT;
      db.prepare("INSERT INTO projects(id,owner_id,name,created_at,updated_at,mode) VALUES (?,?,'Example project',?,?,'PERSONAL')")
        .run(projectId, actor, at, at);
      // Private staging references let native capture write the real event envelope.
      // This store has no approvals and cannot be read or used by the live lifecycle.
      db.prepare("INSERT INTO extensions(id,owner_id,hook_id,name,created_at,draft_version) VALUES (?,?,?,'Example rule',0,0)")
        .run(itemId, actor, hooks.includes(TASK_HOOK) ? TASK_HOOK : TASK_CREATED);
      db.prepare("INSERT INTO extension_revisions VALUES (?,?,'authored',?,'customer')").run(revisionId, actor, json(bundle.manifest));
      db.prepare('INSERT INTO extension_revision_links VALUES (?,?,?)').run(revisionId, actor, itemId);
      for (const hook of [...hooks, BEFORE_CREATE]) db.prepare('INSERT INTO extension_selections VALUES (?,?,?,?,?)')
        .run(actor, hook, pins[hook] ? revisionId : null, 0, pins[hook] ? json(pins[hook]) : null);
    });
    const shared = createSharedCompletion({ db, guard, clock: bundle.exampleClock, lifecycle: {
      pinnedPreparedEvent: exact,
      preparedCompletionAdmission(owner, anchor) {
        exact({ owner_id: owner, item_id: anchor.extension_id, revision_id: anchor.revision_id, hook_id: TASK_CREATED,
          pins: anchor.binding_pins, revoked_at: null });
        return paired ? { revisionId, generation: 0, pins: json(pins[TASK_HOOK]) } : null;
      },
      completionBundlePins(row) {
        exact(row.hook_id ? row : { ...row, hook_id: TASK_HOOK });
        return json(pins[TASK_HOOK]);
      },
    } });
    let at = CHECK_ADDED_AT;
    const service = taskService(db, { guard, sharedCompletion: shared, now: () => at }), saved = new Map(), rows = [], invocations = [], nativeEvents = [];
    for (const { id: step, operation, args } of actions) {
      authority();
      const create = operation === taskSave.id, hook = create ? TASK_CREATED : TASK_HOOK;
      at = create ? CHECK_ADDED_AT : CHECK_COMPLETED_AT;
      const task = create ? await service.createTask(actor, { ...args, projectId }, {
        operationId: randomUUID(), authorize: authority, signal, deadline: exampleDeadline(bundle.exampleClock),
      })
        : await service.completeTask(actor, saved.get(args.savedStep), { authorize: authority, signal });
      if (create) saved.set(step, task.id);
      const admitted = db.prepare('SELECT * FROM task_events WHERE owner_id=? AND source_task_id=? AND hook_id=?').get(actor, task.id, hook);
      const ran = !!bundle.bindings[hook] && await shared.run(admitted.event_id);
      authority();
      const reaction = ran && shared.reaction(actor, task.id, false, hook);
      if (ran) {
        const receipt = (create ? db.prepare('SELECT receipt FROM shared_created_updates WHERE event_id=? AND receipt IS NOT NULL').get(admitted.event_id)
          ?? db.prepare('SELECT receipt FROM shared_personal_created_receipts WHERE event_id=?').get(admitted.event_id)
          : db.prepare('SELECT receipt FROM shared_completion_events WHERE id=?').get(admitted.event_id))?.receipt;
        invocations.push({ step, entrypoint: hook });
        nativeEvents.push({ step, entrypoint: hook, id: admitted.event_id, originalKey: admitted.original_key,
          revisionId: admitted.revision_id, receiptDigest: receipt ? digest(receipt) : null });
      }
      if (bundle.bindings[hook] && (!reaction || reaction.state !== 'FINISHED' || reaction.outcome?.classification !== 'COMPLETED'
          || !reaction.receipt && reaction.outcome.effects?.some(effect => effect.effect !== 'NONE'))) {
        rows.push({ step, state: 'UNKNOWN' });
        continue;
      }
      const row = db.prepare('SELECT status,priority,tags,due_at FROM tasks WHERE id=?').get(task.id);
      const updated = reaction?.capability === 'tasks.update' && !!reaction.receipt;
      const created = !updated && reaction?.receipt?.value?.id;
      const made = created && db.prepare('SELECT title,notes,tags,priority,due_at FROM tasks WHERE owner_id=? AND id=?').get(actor, created);
      rows.push({ step, state: 'KNOWN', facts: { status: row.status.toUpperCase(), priority: row.priority,
        tags: JSON.parse(row.tags), dueAt: row.due_at ?? '', effect: updated ? 'UPDATED' : created ? 'CREATED' : 'NONE',
        createdTitle: made?.title ?? '', createdDetails: made ? { notes: made.notes, tags: JSON.parse(made.tags), priority: made.priority, dueAt: made.due_at ?? '' } : {} } });
    }
    return { bundleDigest: bundle.bundleDigest, caseDigest, rows, invocations, nativeEvents };
  } finally { await guard.close(); db.close(); }
}

async function observeTaskCreateCase({ binding, projectId, actor, actions, check, signal, scope, invocations, exampleClock }) {
  const db = openData(':memory:', { seed: false });
  const guard = createTaskCreateGuard({ db, commitReserveMs: 100 });
  try {
    check();
    const at = CHECK_ADDED_AT;
    transaction(db, () => {
      db.prepare('INSERT INTO users VALUES (?,?)').run(actor, 'Example actor');
      db.prepare("INSERT INTO projects(id,owner_id,name,created_at,updated_at,mode) VALUES (?,?,'Example project',?,?,?)")
        .run(projectId, actor, at, at, scope);
      if (scope === 'TEAM') db.prepare("INSERT INTO project_members VALUES (?,?,'ADMIN')").run(projectId, actor);
    });
    let decision;
    const observedGuard = invocations ? { ...guard, async check(input) {
      const result = await guard.check(input);
      decision = result.status;
      return result;
    } } : guard;
    const tasks = taskService(db, { guard: observedGuard });
    const observations = [];
    for (const { id: step, operation, args } of actions) {
      check();
      if (operation !== taskCreate.id || !validArgs(args)) throw new PreparationError('OPERATION_NOT_AVAILABLE', '/actions');
      let id = randomUUID();
      decision = null;
      try {
        const input = { ...args, projectId }, context = {
          signal, deadline: exampleDeadline(exampleClock), authorize: () => { check(); return actor; },
          pinnedBeforeCreate: () => { check(); return binding; },
        };
        if (scope === 'TEAM') {
          const change = await prepareSequenceTaskCreate(db, actor, input, observedGuard, { ...context,
            requestKey: Object.freeze({ type: 'demo.TaskWorkflowKey/1', value: randomUUID() }) });
          transaction(db, () => {
            check();
            change.insert(id, at);
            change.checkCommit();
          });
        } else {
          const task = await tasks.createTask(actor, input, { ...context, operationId: id });
          id = task.id;
        }
        const taskSaved = !!db.prepare('SELECT 1 FROM tasks WHERE id=? AND project_id=?').get(id, projectId);
        if (taskSaved && decision === 'ALLOWED') invocations?.push({ step, entrypoint: BEFORE_CREATE });
        observations.push(taskSaved ? { step, state: 'KNOWN', facts: { statusCode: 201, taskSaved, message: '' } }
          : { step, state: 'UNKNOWN' });
      } catch (error) {
        check();
        const [denied, unavailable] = scope === 'TEAM' ? ['TASK_CREATE_DENIED', 'TASK_CREATE_UNAVAILABLE'] : ['RULE_DENIED', 'CHECK_UNAVAILABLE'];
        if (!(error instanceof AppError) || ![denied, unavailable, 'STALE_ATTEMPT'].includes(error.code)) throw error;
        const taskSaved = scope === 'TEAM' ? !!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)
          : tasks.getCreateOperation(actor, id).state !== 'NOT_CREATED';
        if (!taskSaved && error.code === denied && decision === 'DENIED') invocations?.push({ step, entrypoint: BEFORE_CREATE });
        observations.push(error.code === denied && !taskSaved
          ? { step, state: 'KNOWN', facts: { statusCode: 422, taskSaved, message: error.message } }
          : { step, state: 'UNKNOWN' });
      }
    }
    check();
    return observations;
  } finally { await guard.close(); db.close(); }
}
