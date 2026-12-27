import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bindModel, invokeProgram, prepareProgram } from '@keir/runtime-node';

const reviewModel = readFileSync(new URL('../extensions/personal-review/dcm.json', import.meta.url));
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;

// A stored revision must already have been matched to its proof by the caller.
export function preparePersonalReview(artifactBytes) {
  const binding = bindModel(reviewModel, {});
  if (binding.diagnostic || !binding.boundModel) throw new Error('The Personal review model is unavailable.');
  const program = prepareProgram(artifactBytes, binding.boundModel);
  if (program.diagnostic || !program.prepared) throw new Error('The Personal review revision is unavailable.');
  return async (id, input, deadline) => {
    const outcome = await invokeProgram(program.prepared, input, {
      bindings: {}, requestKey: Object.freeze(Object.create(null)), event: { id: randomUUID(), source: id }, deadline,
    });
    if (outcome.classification === 'COMPLETED' && Array.isArray(outcome.effects) && outcome.effects.length === 0) return outcome.result;
  };
}

// The caller prepares one checked revision and supplies its exact ordered sections.
// Only a successfully validated runtime outcome supplies a result here.
export async function evaluatePersonalReview({ snapshot, sections, evaluate, authorize, deadline, signal }) {
  const byId = new Map(sections.map(section => [section.id, { ...section, tasks: [] }]));
  if (byId.size !== sections.length) throw new Error('Review sections are ambiguous.');
  let shown = 0, hidden = 0, failed = 0;
  for (const task of snapshot.tasks) {
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() >= deadline.expiresAtMs) break;
    authorize();
    const { id, title, projectName, status, ...facts } = task;
    let result;
    try {
      result = await evaluate(id, { ...facts, status: status === 'open' ? 'OPEN' : 'COMPLETED' }, deadline, signal);
    } catch {
      failed++;
      continue;
    }
    signal?.throwIfAborted();
    const section = result && byId.get(result.sectionId);
    if (deadline.clock.nowMs() >= deadline.expiresAtMs) failed++;
    else if (result?.visible === false && Object.keys(result).length === 1) hidden++;
    else if (result?.visible !== true || Object.keys(result).length !== 3 || !section || typeof result.reason !== 'string'
      || !result.reason.trim() || !result.reason.isWellFormed() || Buffer.byteLength(result.reason) > 256) failed++;
    else {
      section.tasks.push({ id, title, projectName, reason: result.reason });
      shown++;
    }
  }
  signal?.throwIfAborted();
  authorize();
  const scanned = shown + hidden + failed;
  for (const section of byId.values()) section.tasks.sort((a, b) => compareText(a.title, b.title) || compareText(a.id, b.id));
  return { scanned, shown, hidden, failed, truncated: snapshot.truncated || scanned < snapshot.tasks.length, sections: [...byId.values()] };
}
