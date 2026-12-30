import { randomUUID } from 'node:crypto';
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

const limit = 100;
const validTaskId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.isWellFormed();
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function createTaskImpactPreview({ db, compiler }) {
  const keys = new WeakMap();
  const binding = bindModel(model, { [capability]: { version, mode: 'simulation', keyType,
    async invoke({ tag }, _protected, remaining, { requestKey, event }) {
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
    },
  } });
  if (!binding.boundModel || binding.diagnostic) throw new Error('Invalid manual task impact model');
  let compiled;
  let compile;
  async function artifact() {
    if (!compile) compile = compiler ?? (await import('@keir/authoring/compiler')).createCompiler({ modelBytes: model,
      javaExecutable: process.env.KEIR_JAVA_BIN });
    compiled ??= compile.compile(source).then(result => {
      if (!result.artifact) throw new Error('Manual task impact compilation failed');
      return result.artifact;
    }).catch(error => { compiled = undefined; throw error; });
    return compiled;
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
    appendTaskTag([], params.tag);
    const ids = [...new Set(input.taskIds)];
    const read = id => readCustomizationTask(db, owner, id);
    let bytes;
    try { verifyRuntimePackage(); bytes = await artifact(); }
    catch { throw new AppError(503, 'The exact tag rule is unavailable.'); }
    authorize();
    const clock = { nowMs: () => Math.floor(performance.now()) };
    const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
    const records = ids.map(read);
    const program = prepareProgram(bytes, binding.boundModel, params);
    if (!program.prepared) throw new AppError(503, 'The exact tag rule is unavailable.');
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
          outcome = await invokeProgram(program.prepared, { open: target.status === 'open', title: params.terms.length ? title : '' }, {
            bindings: {}, requestKey, event: { id: eventId, source: id }, deadline,
          });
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
    return { ...report, artifactDigest: digest(bytes), configDigest: program.configDigest };
  };
}
