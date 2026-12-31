import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ENVIRONMENT, prepareProgram } from '@keir/runtime-node';
import { admissionModel as admit, digest, json } from '@keir/authoring/identity';
import { PERSONAL_REVIEW } from './personal-review.mjs';

export { digest, json };
// Cache registered execution definitions, not individual authored revisions.
export const definitionKey = pins => json(Object.fromEntries([
  'modelDigest', 'modelRef', 'definitionId', 'compiler', 'environment', 'packageIntegrity', 'hook', 'consumer', 'adapter',
].map(name => [name, pins?.[name]])));
export const TASK_HOOK = 'TaskCompleted';
export const BEFORE_CREATE = 'TaskBeforeCreate';
export const BEFORE_COMPLETE = 'TaskBeforeComplete';
export const TASK_CREATED = 'TaskCreated';
export const TASK_EVENT_HOOKS = Object.freeze([TASK_CREATED, TASK_HOOK]);
export const TASK_HOOKS = Object.freeze([...TASK_EVENT_HOOKS, 'TaskBeforeCreate']);
export const TASK_DEFINITION = 'daymark.task-workflow/1';
export const SHARED_COMPLETION_DEFINITION = 'daymark.shared-task/1';
export const SHARED_LOOKUP_DEFINITION = 'daymark.shared-task/2';
export const SHARED_PRIORITY_DEFINITION = 'daymark.shared-task/3';
export const SHARED_DUE_DEFINITION = 'daymark.shared-task/4';
export const SHARED_TAG_DEFINITION = 'daymark.shared-task/5';
export const SHARED_COMPLETED_UPDATE = 'daymark.shared-task/6';
export const SHARED_CREATED_DEFINITION = 'daymark.shared-task-created/1';
export const SHARED_CREATED_UPDATE = 'daymark.shared-task-created/2';
export const ownedProjectDefinitionId = (hook, version = '1') => `daymark.personal-owned-projects/${hook}/${version}`;
const SHARED_GUARD_DEFINITION = 'daymark.shared-before-create/1';
export const OWNED_GUARD_DEFINITION = 'daymark.shared-before-create/2';
const SHARED_COMPLETION_GATE = 'daymark.shared-before-complete/1';
const taskModelDigest = 'sha256:8625b03345541d8042f02097a61684f5d7a9cd2f99b3642931e43478f3fbcaf8';
const createdDigests = {
  PERSONAL: 'sha256:1df983ef48df61bef6ec650ad2181807c3d7b1b6e6ed8bd72293808151d99f6f',
  TEAM: 'sha256:1037bdda0d4767c39ffd108e6f34047fcedb5c3fc1cb762754147481e96b03d4',
};
const guardDigests = {
  PERSONAL: 'sha256:fedbdaef4efcd5f5e437d289e25df1ba2d55f8e8d4358d5ebe48163e459d7229',
  TEAM: 'sha256:917bb650979e33ea4671f5475c36ce7fe42ee96eb0ab741af134437f7c20ec68',
};
export const ownedSourceUpdate = definitionId => TASK_EVENT_HOOKS.some(hook => definitionId === ownedProjectDefinitionId(hook, '2'));
export const exactLookupUpdate = definitionId => TASK_EVENT_HOOKS.some(hook => definitionId === ownedProjectDefinitionId(hook, '5'));
export const exactSourceUpdate = definitionId => exactLookupUpdate(definitionId) || TASK_EVENT_HOOKS.some(hook => definitionId === ownedProjectDefinitionId(hook, '3'));
export const exactOwnedCreate = definitionId => TASK_EVENT_HOOKS.some(hook => definitionId === ownedProjectDefinitionId(hook, '4'));
export const sharedSourceUpdate = definitionId => [SHARED_PRIORITY_DEFINITION, SHARED_DUE_DEFINITION, SHARED_TAG_DEFINITION, SHARED_COMPLETED_UPDATE,
  ...['2', '3', '5'].map(version => ownedProjectDefinitionId(TASK_HOOK, version))].includes(definitionId);
export const createdSourceUpdate = definitionId => [SHARED_CREATED_UPDATE,
  ...['2', '3', '5'].map(version => ownedProjectDefinitionId(TASK_CREATED, version))].includes(definitionId);
export const combinedSourceUpdate = definitionId => createdSourceUpdate(definitionId) || definitionId === SHARED_COMPLETED_UPDATE
  || ownedSourceUpdate(definitionId) || exactSourceUpdate(definitionId);

export const COMPILER = 'keir-compiler-java/0.9.0';
export const SOURCE_FORMAT = 'keir/5', ARTIFACT_FORMAT = 'keir-artifact/6', SCENARIO_FORMAT = 'keir-scenario/6';
// Every definition runs on the installed runtime. Its file list is part of the reviewed source.
const packageIntegrity = 'sha512-7cvbHZfLZhZ+jFvpBK2QmFzQz39aRsF9BNtAiYA6pSqJoztmMNYCI7d9bnXZlE2ejWbPvCA9wQgT/IJk5f7gng==';
const installedFilesDigest = 'sha256:967b1b4028b4bfbdeb116a41fdcb377b4aebfe1d241ad5835e5c27a05dd94e67';
const load = path => readFileSync(new URL('../' + path, import.meta.url));
const reviewDefinitionId = 'daymark.personal-review/2';
const rankedReviewDefinitionId = 'daymark.personal-review/3';
export const isRankedReview = pins => pins?.definitionId === rankedReviewDefinitionId;
export function personalReviewDefinition(ranked = false) {
  const model = JSON.parse(load('extensions/personal-review/dcm.json'));
  const definitionId = ranked ? rankedReviewDefinitionId : reviewDefinitionId;
  if (ranked) {
    model.domain.version = '3';
    const { input, output } = model.entrypoints[PERSONAL_REVIEW];
    model.types[input].fields.title = 'String';
    model.types[output].fields.clientRank = 'Integer';
    model.types.Terms = { kind: 'list', element: 'String', maxItems: 8 };
    model.types.MatchMode = { kind: 'enum', values: ['WHOLE_WORD', 'SUBSTRING'] };
    Object.assign(model.types.TaskViewSettings.fields, { terms: 'Terms', mode: 'MatchMode', ignoreCase: 'Boolean' });
  }
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  const modelRef = { domainId: model.domain.id, domainVersion: model.domain.version, format: model.format,
    digest: modelDigest, descriptorRecipe: 'keir-record-descriptors/3' };
  return { definitionId, dcmBytes,
    pins: { modelDigest, modelRef, definitionId, compiler: COMPILER, environment: ENVIRONMENT, packageIntegrity,
      hook: PERSONAL_REVIEW, consumer: model.entrypoints[PERSONAL_REVIEW].consumer, adapter: 'native-personal-review/1' } };
}
const sharedDigests = { 1: {
  PERSONAL: 'sha256:decb399c436822e896d1044504e83cdae2ebaac412bd1297fdf6029a6cc87beb',
  TEAM: 'sha256:04282f3e35655892691a92c6d47c4dfeb6ddcf40c42e53c8185d55b2ec2513dc',
}, 2: {
  PERSONAL: 'sha256:571121e24f01f32aed6f039a78418342cee15dcefd6a9c6834e8c067653a602d',
  TEAM: 'sha256:53cdbaa371e684ca7c56c48d291fe3e928d28328aa71a2ea9650b65b5df58d33',
}, 3: {
  PERSONAL: 'sha256:f0df8e0b2ce6105790f6e74457209c40f8af0d4f48fb7b3b95f221da687a552c',
  TEAM: 'sha256:ff63005b43daa9c67ac33143a19544c62ee8b02775727869ed101f58af5680fe',
}, 4: {
  PERSONAL: 'sha256:170c2e65cbf71979230198960736360f91eacdfbacf8c88ec56ec848fee76d6f',
  TEAM: 'sha256:4b0586354fd376001a72b3f0ce7a493823497df181e182d8ae93c0b581fab146',
}, 5: {
  PERSONAL: 'sha256:2648a883abfefcd850669e891f6f47c494b49d4bce80a63b2b500df4037482c0',
  TEAM: 'sha256:af2f669c7acaa13ffffcf3d1044238a4c6742d0ab97e02cd8d64d769c6cdb2ef',
}, 6: {
  PERSONAL: 'sha256:81449669d82e6c889df17cdfc73ad63ee6b2e1addaf8931c67b194fbc52f550e',
  TEAM: 'sha256:becddf1c38693b91a895df0bf44b422128b8e9aa77de9fcc077aaf8736f08f0a',
} };

export function sharedCompletionDefinition(scope, version = '5') {
  if (!Object.hasOwn(sharedDigests, version) || !Object.hasOwn(sharedDigests[version], scope)) throw new Error('Unsupported shared task scope');
  const combined = version === '6', tags = combined || version === '5', due = tags || version === '4', priority = due || version === '3', lookup = version !== '1';
  const definitionId = combined ? SHARED_COMPLETED_UPDATE : tags ? SHARED_TAG_DEFINITION : due ? SHARED_DUE_DEFINITION : priority ? SHARED_PRIORITY_DEFINITION
    : lookup ? SHARED_LOOKUP_DEFINITION : SHARED_COMPLETION_DEFINITION;
  const base = JSON.parse(readCurrentDefinition().dcmBytes);
  const { Task, TaskId, ProjectId, UserId, EventId, Priority, TaskStatus, TaskEvent, Report, WorkflowStatus, TaskReference, Tags } = base.types;
  const create = base.capabilities['tasks.create'];
  const binding = 'agent';
  if (scope === 'TEAM') Object.assign(create.parameters, {
    parentTaskId: { type: 'TaskId', binding, optional: true },
    assigneeId: { type: 'UserId', binding, optional: true },
  });
  const entrypoint = { ...base.entrypoints[TASK_HOOK], effectGrant: 1 };
  const model = { format: base.format, domain: { id: `daymark.shared-task.${scope.toLowerCase()}`, version },
    hostKey: { source: 'requestKey', type: 'daymark.SharedTaskEventKey/1' },
    types: { Task, TaskId, ProjectId, UserId, EventId, Priority, TaskStatus, TaskEvent, Report, WorkflowStatus, TaskReference, Tags,
      ...(lookup && { OpenMatch: base.types.OpenMatch }) },
    entrypoints: { [TASK_HOOK]: entrypoint },
    capabilities: { 'tasks.get': base.capabilities['tasks.get'], 'tasks.create': { ...create, version: '3' },
      ...(lookup && { 'tasks.openMatch': base.capabilities['tasks.openMatch'] }),
      ...(priority && { 'tasks.update': { ...base.capabilities['tasks.update'], version: combined ? '5' : tags ? '4' : due ? '3' : '2',
        parameters: { actorId: base.capabilities['tasks.update'].parameters.actorId, priority: { type: 'Priority', binding, ...(due && { optional: true }) },
          ...(due && { dueAt: { type: 'Timestamp', binding, optional: true }, clearDue: { type: 'Boolean', binding, optional: true } }),
          ...(tags && { addTag: base.capabilities['tasks.update'].parameters.addTag }) } } }) } };
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  if (modelDigest !== sharedDigests[version][scope]) throw new Error('Shared task model digest mismatch: ' + modelDigest);
  const modelRef = { domainId: model.domain.id, domainVersion: model.domain.version, format: model.format,
    digest: modelDigest, descriptorRecipe: 'keir-record-descriptors/3' };
  return { definitionId, dcmBytes,
    pins: { modelDigest, modelRef, definitionId, compiler: COMPILER, environment: ENVIRONMENT, packageIntegrity,
      hook: TASK_HOOK, consumer: entrypoint.consumer, adapter: 'native-shared-completion/1' } };
}

export function sharedCreatedDefinition(scope, version = '1') {
  if (!['1', '2'].includes(version)) throw new Error('Unsupported shared created version');
  const base = sharedCompletionDefinition(scope);
  const model = JSON.parse(base.dcmBytes);
  model.domain = { id: `daymark.shared-task-created.${scope.toLowerCase()}`, version };
  const entry = JSON.parse(readCurrentDefinition(TASK_CREATED).dcmBytes).entrypoints[TASK_CREATED];
  model.entrypoints = { [TASK_CREATED]: { ...entry, effectGrant: 1 } };
  const definitionId = version === '1' ? SHARED_CREATED_DEFINITION : SHARED_CREATED_UPDATE;
  if (version === '1') delete model.capabilities['tasks.update'];
  else model.capabilities['tasks.update'].version = '5';
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  if (version === '1' && modelDigest !== createdDigests[scope]) throw new Error('Shared created model digest mismatch: ' + modelDigest);
  return { definitionId, dcmBytes, pins: { ...base.pins, modelDigest,
    modelRef: { ...base.pins.modelRef, domainId: model.domain.id, domainVersion: model.domain.version, digest: modelDigest },
    definitionId, hook: TASK_CREATED, consumer: entry.consumer, adapter: 'native-shared-created/' + version } };
}

export function ownedProjectDefinition(hook, version = '1') {
  if (!TASK_EVENT_HOOKS.includes(hook) || !['1', '2', '3', '4', '5'].includes(version)) throw new Error('Unsupported owned-project definition');
  const update = ['2', '3', '5'].includes(version);
  const base = hook === TASK_CREATED ? sharedCreatedDefinition('PERSONAL', update ? '2' : '1')
    : sharedCompletionDefinition('PERSONAL', update ? '6' : '5');
  const model = JSON.parse(base.dcmBytes), definitionId = ownedProjectDefinitionId(hook, version);
  model.domain = { id: `daymark.personal-owned-projects.${hook.toLowerCase()}`, version };
  if (update) delete model.capabilities['tasks.create'];
  else {
    delete model.capabilities['tasks.update'];
    model.capabilities['tasks.create'].version = '4';
  }
  model.capabilities['tasks.openMatch'].version = '2';
  if (version === '3') delete model.capabilities['tasks.openMatch'];
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  return { definitionId, dcmBytes, pins: { ...base.pins, definitionId, modelDigest,
    modelRef: { ...base.pins.modelRef, domainId: model.domain.id, domainVersion: model.domain.version, digest: modelDigest },
    adapter: 'native-personal-owned-projects/' + version } };
}

export function sharedBeforeCreateDefinition(scope, version = '1') {
  if (!Object.hasOwn(guardDigests, scope)) throw new Error('Unsupported shared task scope');
  if (version !== '1' && (version !== '2' || scope !== 'PERSONAL')) throw new Error('Unsupported shared guard version');
  const current = readCurrentDefinition(BEFORE_CREATE);
  const base = JSON.parse(current.dcmBytes), entry = base.entrypoints[BEFORE_CREATE];
  const domain = { id: `daymark.shared-before-create.${scope.toLowerCase()}`, version };
  const capabilities = { 'tasks.openMatch': base.capabilities['tasks.openMatch'] };
  if (version === '2') capabilities['tasks.get'] = base.capabilities['tasks.get'];
  const model = { ...base, domain, entrypoints: { [BEFORE_CREATE]: entry }, capabilities };
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  if (version === '1' && modelDigest !== guardDigests[scope]) throw new Error('Shared guard model digest mismatch: ' + modelDigest);
  const definitionId = version === '2' ? OWNED_GUARD_DEFINITION : SHARED_GUARD_DEFINITION;
  return { definitionId, dcmBytes, pins: { ...current.pins, modelDigest,
    modelRef: { ...current.pins.modelRef, domainId: domain.id, domainVersion: domain.version, digest: modelDigest },
    definitionId, adapter: 'native-shared-before-create/' + version } };
}

export function sharedBeforeCompleteDefinition(scope) {
  if (scope !== 'TEAM') throw new Error('Completion gates require Team scope');
  const base = sharedBeforeCreateDefinition(scope), model = JSON.parse(base.dcmBytes);
  model.domain = { id: 'daymark.shared-before-complete.team', version: '1' };
  const entry = { ...model.entrypoints[BEFORE_CREATE], input: 'CompletionCandidate', event: { idType: 'EventId', sourceType: 'TaskId' },
    consumer: { ...model.entrypoints[BEFORE_CREATE].consumer, id: 'daymark.task.beforeComplete' } };
  model.entrypoints = { [BEFORE_COMPLETE]: entry };
  model.types.CompletionCandidate = { kind: 'record', fields: { ...model.types.TaskCreateProposal.fields,
    title: 'String', taskId: 'TaskId', creationEventId: 'EventId' } };
  model.types.LinkedTaskStatus = { kind: 'enum', values: ['MISSING', 'OPEN', 'COMPLETED'] };
  model.types.LinkedTaskSummary = { kind: 'record', fields: { status: 'LinkedTaskStatus' } };
  model.types = Object.fromEntries(['TaskId', 'EventId', 'ProjectId', 'UserId', 'Priority', 'Tags', 'Decision',
    'TaskCreateDecision', 'CompletionCandidate', 'LinkedTaskStatus', 'LinkedTaskSummary'].map(name => [name, model.types[name]]));
  model.capabilities = { 'tasks.linkedTask': { version: '1', effect: 'READ', errors: ['ACCESS_DENIED'],
    parameters: { actorId: { type: 'UserId', binding: 'host' }, parentTaskId: { type: 'TaskId', binding: 'agent' },
      originEventId: { type: 'EventId', binding: 'agent' } }, result: 'LinkedTaskSummary' } };
  const dcmBytes = Buffer.from(json(model)), modelDigest = digest(dcmBytes);
  return { definitionId: SHARED_COMPLETION_GATE, dcmBytes, pins: { ...base.pins, modelDigest,
    modelRef: { ...base.pins.modelRef, domainId: model.domain.id, domainVersion: model.domain.version, digest: modelDigest },
    definitionId: SHARED_COMPLETION_GATE, hook: BEFORE_COMPLETE, consumer: entry.consumer, adapter: 'native-shared-before-complete/1' } };
}

export function readCurrentDefinition(hookId = TASK_HOOK) {
  if (!TASK_HOOKS.includes(hookId)) throw new Error('Unsupported host definition');
  const dcmBytes = load('extensions/task-effect/dcm.json'), modelDigest = digest(dcmBytes);
  if (modelDigest !== taskModelDigest) throw new Error('Invalid model selection');
  const model = JSON.parse(dcmBytes), entrypoint = model.entrypoints[hookId];
  const modelRef = { domainId: model.domain.id, domainVersion: model.domain.version, format: model.format,
    digest: modelDigest, descriptorRecipe: 'keir-record-descriptors/3' };
  return { definitionId: TASK_DEFINITION, dcmBytes, catalog: { hooks: [
    { id: 'TaskCreated', label: 'Task added', description: 'React after a task is added', effect: 'WRITE', trigger: 'EVENT' },
    { id: TASK_HOOK, label: 'Task completed', description: 'React after a task is completed', effect: 'WRITE', trigger: 'EVENT' },
    { id: BEFORE_CREATE, label: 'Before a new task is saved', description: 'Check a new task before it is added', effect: 'READ', trigger: 'REQUEST' },
  ] },
    pins: { modelDigest, modelRef, definitionId: TASK_DEFINITION, compiler: COMPILER, environment: ENVIRONMENT, packageIntegrity,
      hook: hookId, consumer: entrypoint.consumer, adapter: 'native-task-effect/3' } };
}

export function loadHost(hookId = TASK_HOOK) {
  if (!TASK_HOOKS.includes(hookId) || arguments.length > 1) throw new Error('Unsupported host definition');
  verifyRuntimePackage();
  return readCurrentDefinition(hookId);
}

let runtimeCheck;
// A synchronous batch reads one deployment. Recheck at the next batch and after any await.
export function withRuntimePackageCheck(read) {
  if (runtimeCheck) return read();
  runtimeCheck = {};
  try { return read(); }
  finally { runtimeCheck = undefined; }
}

export function verifyRuntimePackage() {
  if (!runtimeCheck) return checkRuntimePackage();
  if (!runtimeCheck.result) {
    try { checkRuntimePackage(); runtimeCheck.result = { passed: true }; }
    catch (error) { runtimeCheck.result = { passed: false, error }; }
  }
  if (!runtimeCheck.result.passed) throw runtimeCheck.result.error;
}

function checkRuntimePackage() {
  const runtime = JSON.parse(load('vendor/keir-runtime-provenance.json'));
  const installedRoot = new URL('../', import.meta.resolve('@keir/runtime-node'));
  const installed = JSON.parse(readFileSync(new URL('package.json', installedRoot)));
  if (runtime.integrity !== packageIntegrity || installed.name !== runtime.package || installed.version !== runtime.version
      || 'sha512-' + createHash('sha512').update(load('vendor/' + runtime.archive)).digest('base64') !== packageIntegrity
      || digest(json(runtime.files ?? null)) !== installedFilesDigest
      || json(runtime.environment) !== json(ENVIRONMENT)) throw new Error('Invalid runtime package');
  for (const file of runtime.files) {
    if (!/^(?:LICENSE|README\.md|package\.json|src\/(?:[a-z-]+\.js|UNICODE-LICENSE\.txt|unicode-15\.1\.json))$/.test(file.path)
        || digest(readFileSync(new URL(file.path, installedRoot))) !== file.sha256) throw new Error('Invalid installed runtime files');
  }
}

export function readDefinitionForPins(pins) {
  if ([reviewDefinitionId, rankedReviewDefinitionId].includes(pins?.definitionId)) {
    const trusted = personalReviewDefinition(isRankedReview(pins));
    if (definitionKey(trusted.pins) !== definitionKey(pins) || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if (exactOwnedCreate(pins?.definitionId) || exactSourceUpdate(pins?.definitionId) || ownedSourceUpdate(pins?.definitionId)
      || TASK_EVENT_HOOKS.some(hook => pins?.definitionId === ownedProjectDefinitionId(hook))) {
    const trusted = ownedProjectDefinition(pins.hook, exactLookupUpdate(pins.definitionId) ? '5' : exactOwnedCreate(pins.definitionId) ? '4'
      : exactSourceUpdate(pins.definitionId) ? '3' : ownedSourceUpdate(pins.definitionId) ? '2' : '1');
    if (definitionKey(trusted.pins) !== definitionKey(pins) || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if (pins?.definitionId === SHARED_COMPLETION_GATE) {
    const trusted = sharedBeforeCompleteDefinition('TEAM');
    if (definitionKey(trusted.pins) !== definitionKey(pins) || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if ([SHARED_CREATED_DEFINITION, SHARED_CREATED_UPDATE].includes(pins?.definitionId)) {
    const version = pins.definitionId === SHARED_CREATED_UPDATE ? '2' : '1';
    const trusted = Object.keys(createdDigests).map(scope => sharedCreatedDefinition(scope, version))
      .find(host => definitionKey(host.pins) === definitionKey(pins));
    if (!trusted || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if ([SHARED_GUARD_DEFINITION, OWNED_GUARD_DEFINITION].includes(pins?.definitionId)) {
    const trusted = pins.definitionId === OWNED_GUARD_DEFINITION ? sharedBeforeCreateDefinition('PERSONAL', '2')
      : sharedBeforeCreateDefinition(Object.keys(guardDigests).find(scope => guardDigests[scope] === pins.modelDigest));
    if (definitionKey(trusted.pins) !== definitionKey(pins) || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if ([SHARED_COMPLETION_DEFINITION, SHARED_LOOKUP_DEFINITION].includes(pins?.definitionId) || sharedSourceUpdate(pins?.definitionId)) {
    const version = pins.definitionId === SHARED_COMPLETED_UPDATE ? '6' : pins.definitionId === SHARED_TAG_DEFINITION ? '5'
      : pins.definitionId === SHARED_DUE_DEFINITION ? '4' : pins.definitionId === SHARED_PRIORITY_DEFINITION ? '3'
      : pins.definitionId === SHARED_LOOKUP_DEFINITION ? '2' : '1';
    const scope = Object.keys(sharedDigests[version]).find(name => sharedDigests[version][name] === pins.modelDigest);
    const trusted = sharedCompletionDefinition(scope, version);
    if (definitionKey(trusted.pins) !== definitionKey(pins) || Object.hasOwn(pins, 'profile')) throw new Error('Host definition mismatch');
    return trusted;
  }
  if (!pins || !TASK_HOOKS.includes(pins.hook) || pins.definitionId !== TASK_DEFINITION || Object.hasOwn(pins, 'profile'))
    throw new Error('Unsupported host definition');
  const host = readCurrentDefinition(pins.hook);
  for (const [name, expected] of Object.entries(host.pins)) {
    if (json(pins[name]) !== json(expected)) throw new Error('Host definition mismatch');
  }
  return host;
}

export function definitionForPins(pins) {
  verifyRuntimePackage();
  return readDefinitionForPins(pins);
}

// This adapter only admits bytes. Business operations are bound separately.
export function admissionModel(artifactBytes, host, resolveTrustedDefinition) {
  if (resolveTrustedDefinition) verifyRuntimePackage();
  return admit(artifactBytes, host, resolveTrustedDefinition ?? definitionForPins);
}

export function admitArtifact(artifactBytes, host) {
  const { artifact, boundModel } = admissionModel(artifactBytes, host);
  const result = prepareProgram(artifactBytes, boundModel);
  if (result.diagnostic) throw new Error('Invalid authored program');
  return artifact;
}

export function hostBindings(artifactBytes, owner) {
  const artifact = JSON.parse(Buffer.from(artifactBytes).toString('utf8'));
  return artifact.steps.some(step => step.op === 'CALL') ? { actorId: owner } : {};
}
