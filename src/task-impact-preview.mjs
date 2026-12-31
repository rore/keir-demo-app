import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { bindModel, invokeProgram, prepareProgram, validTextMatchSettings } from '@keir/runtime-node';
import { previewEffects } from '@keir/authoring/effect-preview';
import { AppError, appendTaskTag, readCustomizationTask } from './data.mjs';
import { digest, json, verifyRuntimePackage } from './extension-catalog.mjs';

const hook = 'ManualTaskTag';
const capability = 'tasks.addSelectedTag';
const keyType = 'daymark.ManualTaskTag/1';
const version = '1';
const domain = { id: 'daymark.manualTaskTag', version };
const model = Buffer.from(json({
  format: 'keir-dcm/6', domain, hostKey: { source: 'requestKey', type: keyType }, params: 'Settings',
  types: {
    TaskId: { kind: 'nominal', base: 'String' },
    Terms: { kind: 'list', element: 'String', maxItems: 8 },
    Mode: { kind: 'enum', values: ['WHOLE_WORD', 'SUBSTRING'] },
    Settings: { kind: 'record', fields: { tag: 'String', terms: 'Terms', mode: 'Mode', ignoreCase: 'Boolean' } },
    Task: { kind: 'record', fields: { open: 'Boolean', title: 'String' } },
    Result: { kind: 'record', fields: { changed: 'Boolean' } },
  },
  capabilities: { [capability]: {
    version, effect: 'WRITE', parameters: { tag: { type: 'String', binding: 'agent' } }, result: 'Result', errors: ['TAG_INVALID'],
  } },
  entrypoints: { [hook]: {
    trigger: 'EVENT', placement: 'AFTER_COMMIT', input: 'Task', output: 'Result', effectGrant: 1,
    consumer: { id: 'daymark.manualTaskTag', version, kind: 'EVENT_REPORT' },
    event: { idType: 'TaskId', sourceType: 'TaskId' },
  } },
}));
const defaultParams = { tag: 'review', terms: [], mode: 'WHOLE_WORD', ignoreCase: true };
const source = Buffer.from(json({
  language: 'keir/5', domain: { ...domain, fingerprint: digest(model) }, entrypoint: hook, name: 'tag-selected-tasks',
  params: { type: 'Settings', defaults: defaultParams },
  steps: [
    { id: 'selected', let: { cel: 'input.open && (size(params.terms) == 0 || matchesAny(input.title, params.terms, params.mode, params.ignoreCase))' } },
    { id: 'applied', call: capability, args: { tag: { cel: 'params.tag' } }, when: 'selected' },
  ],
  return: { record: { changed: { cel: 'selected ? applied.changed : false' } } },
}));
export const manualTaskTagSource = () => ({ modelBytes: Buffer.from(model), sourceBytes: Buffer.from(source) });

export const manualTaskTagApproval = Object.freeze({
  revision: 'daymark.manualTaskTag/1', artifactDigest: 'sha256:68f4f0cf580a569062de2d4999700b1cc17ac0ee18616f104c8d7a593ce11d51',
  modelDigest: 'sha256:edfb718e1145babdccfd22657db488869ae7849b9415dd5dfdcf7ef4b4917d6a',
  consumer: 'daymark.manualTaskTag/1', capability, version, semantics: 'daymark.selected-task-native-tags/1',
});

const limit = 100;
const validTaskId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.isWellFormed();
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function readTaskImpactTarget(db, owner, id) {
  const task = readCustomizationTask(db, owner, id);
  const row = db.prepare('SELECT version FROM task_impact_versions WHERE task_id=?').get(id);
  if (!row) throw new AppError(503, 'Task version is unavailable.');
  return { ...task, version: row.version };
}

export function bindTaskImpact(mode, invoke) {
  const { boundModel } = bindModel(model, { [capability]: { version, mode, keyType, invoke } });
  if (!boundModel) throw new AppError(503, 'The exact tag rule is unavailable.');
  return boundModel;
}

export function prepareTaskImpact(binding, params) {
  try {
    verifyRuntimePackage();
    const bytes = readFileSync(new URL('../extensions/task-impact/artifact.json', import.meta.url));
    if (digest(bytes) !== manualTaskTagApproval.artifactDigest || digest(model) !== manualTaskTagApproval.modelDigest)
      throw new Error('Unapproved manual rule');
    const program = prepareProgram(bytes, binding, params);
    if (program.prepared) return program;
  } catch { /* Missing or changed packages cannot authorize execution. */ }
  throw new AppError(503, 'The exact tag rule is unavailable.');
}

export function invokeTaskImpact(program, target, params, { requestKey, eventId, deadline }) {
  return invokeProgram(program.prepared, { open: target.status === 'open', title: params.terms.length ? target.title : '' }, {
    bindings: {}, requestKey, event: { id: eventId, source: target.id }, deadline,
  });
}

export function createTaskImpactPreview({ db, remember }) {
  const keys = new WeakMap();
  let binding;
  async function simulateTag({ tag }, _protected, remaining, { requestKey, event }) {
    const intent = keys.get(requestKey);
    if (!intent || intent.target.id !== event.source || intent.eventId !== event.id || remaining <= 0)
      return { kind: 'TRANSIENT_FAILURE', effect: 'NONE' };
    const { target } = intent;
    let next;
    try { next = appendTaskTag(target.tags, tag); }
    catch (error) {
      if (error instanceof AppError && error.status === 400)
        return { kind: 'BUSINESS_REJECTION', code: 'TAG_INVALID', effect: 'NONE' };
      throw error;
    }
    intent.operation = { capability, version, tag };
    const changed = json(target.tags) !== json(next);
    target.tags = next;
    return { kind: 'SUCCESS', value: { changed }, effect: 'CONFIRMED' };
  }

  return async function preview(owner, input, authorize, signal) {
    authorize();
    if (input?.kind === 'HYPOTHETICAL_IMPORT')
      throw new AppError(422, 'This task tag preview only supports selected saved tasks. It cannot preview a hypothetical import.');
    if (!exact(input, ['kind', 'taskIds', 'criteria']) || input.kind !== 'MANUAL'
        || !Array.isArray(input.taskIds) || input.taskIds.length < 1 || input.taskIds.length > limit
        || !Array.from(input.taskIds).every(validTaskId)
        || !exact(input.criteria, ['tag', 'terms', 'mode', 'ignoreCase']) || !Array.isArray(input.criteria.terms)
        || input.criteria.terms.length > 8 || !validTextMatchSettings(input.criteria.terms, input.criteria.mode, input.criteria.ignoreCase))
      throw new AppError(400, 'Select up to 100 tasks and enter valid tag criteria.');
    const params = structuredClone(input.criteria);
    const [tag] = appendTaskTag([], params.tag);
    const ids = [...new Set(input.taskIds)];
    const read = id => readTaskImpactTarget(db, owner, id);
    const program = prepareTaskImpact(binding ??= bindTaskImpact('simulation', simulateTag), params);
    authorize();
    const logicalTime = Date.now();
    const clock = { nowMs: () => Math.floor(performance.now()) };
    const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
    const records = ids.map(read);
    const report = await previewEffects({
      snapshot: { records, total: records.length, sampled: false, complete: true },
      kind: input.kind, maxRecords: limit, signal, deadline, authorize,
      assertCurrent() {
        if (!isDeepStrictEqual(ids.map(read), records))
          throw new AppError(409, 'The selected tasks changed. Preview the current selection again.');
      },
      async simulate(target) {
        const before = [...target.tags];
        const { id, title } = target;
        const requestKey = Object.freeze({}), eventId = randomUUID();
        const intent = { target, eventId };
        keys.set(requestKey, intent);
        let outcome;
        try {
          outcome = await invokeTaskImpact(program, target, params, { requestKey, eventId, deadline });
        } finally { keys.delete(requestKey); }
        const facts = { title, before, after: target.tags, effects: outcome.effects };
        if (outcome.configDigest !== program.configDigest) return { ...facts, state: 'FAILED' };
        if (outcome.classification === 'BUSINESS_REJECTION') return { ...facts, state: 'INVALID' };
        if (outcome.classification !== 'COMPLETED') return { ...facts, state: 'FAILED' };
        if (!intent.operation) return { ...facts, state: 'EXCLUDED' };
        if (json(before) === json(target.tags)) return { ...facts, state: 'UNCHANGED' };
        return { ...facts, state: 'CHANGE', operation: intent.operation };
      },
    });
    const configDigest = program.configDigest;
    const planId = report.confirmable && remember?.({ owner, logicalTime, params, configDigest,
      approval: manualTaskTagApproval, records, rows: report.rows });
    return { ...report, tag, ...(planId && { planId }), artifactDigest: manualTaskTagApproval.artifactDigest, configDigest };
  };
}
