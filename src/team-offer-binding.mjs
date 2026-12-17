import { BEFORE_COMPLETE, TASK_CREATED } from './extension-catalog.mjs';
import { normalizeTaskTag, normalizeWorkflowTitle, parseWorkflowTagsText } from './task-workflow-values.mjs';

const cel = cel => ({ cel });
const literal = (literal, type = null) => ({ type, literal });
const field = (name, value) => ({ name, value });
const callStep = (id, call, args, when = null) => ({ id, call, args, when, onError: [] });
const expressions = record => Object.entries(record).map(([name, expression]) => field(name, cel(expression)));
const successStatus = { 'tasks.create': 'CREATED', 'tasks.update': 'UPDATED' };

function permitted(model, hook, capability, effect) {
  const entry = model.entrypoints[hook], policy = entry.capabilityPolicy;
  const call = Object.hasOwn(model.capabilities, capability) && model.capabilities[capability];
  if (call?.effect === effect && (!policy?.allow || policy.allow.includes(capability))
      && !policy?.deny?.includes(capability) && policy?.maxCalls?.[capability] !== 0
      && (effect !== 'WRITE' || entry.trigger === 'EVENT' && entry.effectGrant > 0)) return call;
}

function canonical(normalize, value) {
  try { return normalize(value) === value; } catch { return false; }
}

// Takes a schema-validated descriptor, the matching host model, and scoped member access.
// The ordinary compiler and Studio checks still decide whether the rendered program is admissible.
export function lowerTeamOfferBinding(hook, binding, model, currentMember, reject) {
  const { name, domain, tag } = binding;
  if (!model) reject('/domain', 'Select the exact discovered model for this hook.');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) reject('/name', 'Use a lowercase program name starting with a letter.');
  const tags = Array.isArray(tag) ? tag : [tag];
  if (Array.isArray(tag)) {
    if (hook === BEFORE_COMPLETE || tags.length !== 2 || tags[0] === tags[1]
        || !tags.every(value => canonical(normalizeTaskTag, value)))
      reject('/tag', 'Use two distinct canonical tags for an event.');
  } else if (!canonical(normalizeTaskTag, tag)) reject('/tag', 'Use one exact canonical tag.');
  const tagged = source => tags.map(value => `${JSON.stringify(value)} in ${source}.tags`).join(' && ');
  if (hook === BEFORE_COMPLETE) {
    const lookup = permitted(model, hook, 'tasks.linkedTask', 'READ');
    if (!lookup) reject('/domain', 'Select a model with the own-child lookup for this hook.');
    const { comparison, status, denial } = binding;
    const statusType = model.types[lookup.result].fields.status;
    if (!model.types[statusType].values.includes(status)) reject('/status', 'Select a supported linked status.');
    if (!denial.isWellFormed() || !denial.trim() || Buffer.byteLength(denial) > 256)
      reject('/denial', 'Use nonblank denial text of at most 256 UTF-8 bytes.');
    const operator = comparison === 'eq' ? '==' : '!=';
    return { name, domain, steps: [
      callStep('checkTask', 'tasks.linkedTask', expressions({ parentTaskId: 'input.taskId', originEventId: 'input.creationEventId' })),
      { id: 'hold', let: cel(`${tagged('input')} && checkTask.status ${operator} ${JSON.stringify(status)}`) },
    ], return: expressions({ decision: 'hold ? "DENY" : "ALLOW"', message: `hold ? ${JSON.stringify(denial)} : ""` }) };
  }

  const { action } = binding;
  const write = permitted(model, hook, action, 'WRITE');
  if (!write || !permitted(model, hook, 'tasks.get', 'READ'))
    reject('/action', 'Choose a supported write for the discovered event model.');
  const [source, guard] = hook === TASK_CREATED ? ['source', 'matches'] : ['task', 'applies'];
  const seen = new Set();
  const args = binding.args.map(({ name, value }, index) => {
    const path = `/args/${index}`;
    const slot = Object.hasOwn(write.parameters, name) && write.parameters[name];
    if (slot?.binding !== 'agent' || seen.has(name))
      reject(`${path}/name`, 'List each permitted model-bound argument once. Do not supply host-bound arguments.');
    seen.add(name);
    const { type } = slot;
    if (value.ref === 'triggerTaskId' && name === 'parentTaskId' && type === 'TaskId')
      return field(name, cel('input.taskId'));
    if (value.ref === 'sourceProjectId' && name === 'projectId' && type === 'ProjectId')
      return field(name, cel(`${source}.projectId`));
    const raw = value.literal, declared = model.types[type];
    if (typeof raw === 'boolean' && type === 'Boolean') return field(name, literal(raw));
    if (typeof raw === 'string' && raw.isWellFormed()) {
      if (type === 'UserId' && declared?.kind === 'nominal' && declared.base === 'String') {
        if (!currentMember(raw)) reject(`${path}/value`, 'Choose an exact discovered current teammate ID.');
        return field(name, literal(raw, type));
      }
      if (declared?.kind === 'enum' && declared.values.includes(raw)) return field(name, literal(raw));
      if (type === 'String') {
        const valid = name === 'title' ? canonical(normalizeWorkflowTitle, raw) : name === 'addTag' ? canonical(normalizeTaskTag, raw) : true;
        if (!valid) reject(`${path}/value`, 'Use a valid exact task title or canonical tag for this argument.');
        if (name === 'tagsText') try { parseWorkflowTagsText(raw); } catch {
          reject(`${path}/value`, 'Use a bounded comma-separated tag list.');
        }
        return field(name, literal(raw));
      }
    }
    reject(`${path}/value`, 'Choose a supported literal or triggering-task reference for this argument.');
  });
  if (!args.length || Object.entries(write.parameters).some(([name, slot]) => slot.binding === 'agent' && !slot.optional && !seen.has(name)))
    reject('/args', 'Supply the required model-bound arguments for this write.');
  return { name, domain, steps: [
    callStep(source, 'tasks.get', expressions({ taskId: 'input.taskId' })),
    { id: guard, let: cel(tagged(source)) },
    callStep('followup', action, args, guard),
  ], return: expressions({ status: `${guard} ? "${successStatus[action]}" : "NO_OP"` }) };
}
