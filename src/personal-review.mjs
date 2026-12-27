import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { bindModel, invokeProgram, prepareProgram } from '@keir/runtime-node';

const reviewModel = readFileSync(new URL('../extensions/personal-review/dcm.json', import.meta.url));
export const PERSONAL_REVIEW = 'PersonalReview';
export const PERSONAL_REVIEW_SAMPLE_PROJECT = 'example-personal-project';
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const reviewText = value => typeof value === 'string' && value.trim() && value.isWellFormed() && Buffer.byteLength(value) <= 256;

export function validPersonalReviewResult(result) {
  if (!result || Object.keys(result).length !== 3) return false;
  return result.visible === false ? result.sectionId === '' && result.reason === ''
    : result.visible === true && Boolean(reviewText(result.sectionId) && reviewText(result.reason));
}

function validSections(sections) {
  return Array.isArray(sections) && sections.length > 0 && sections.length <= 16
    && sections.every(section => section && Object.keys(section).length === 2
      && reviewText(section.id) && section.id === section.id.trim() && Buffer.byteLength(section.id) <= 64
      && reviewText(section.label) && section.label === section.label.trim() && Buffer.byteLength(section.label) <= 120)
    && new Set(sections.map(({ id }) => id)).size === sections.length;
}

export function validPersonalReviewView(view) {
  return !!view && Object.keys(view).length === 3 && view.entrypoint === PERSONAL_REVIEW
    && view.sectionField === 'sectionId' && validSections(view.sections);
}

// Nominal project constants only enter this capability-free model through typed lets.
export function unavailableReviewProject(db, owner, programs, cases) {
  const owned = db.prepare("SELECT 1 FROM projects WHERE id=? AND owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL");
  for (const [index, program] of programs.entries()) {
    let source;
    try { source = JSON.parse(program.source); } catch { return `/programs/${index}/source`; }
    if (!Array.isArray(source?.steps)) return `/programs/${index}/source/steps`;
    for (const [step, statement] of source.steps.entries()) {
      const binding = statement?.let;
      if (binding?.type === 'ProjectId' && (typeof binding.literal !== 'string' || !owned.get(binding.literal, owner)))
        return `/programs/${index}/source/steps/${step}/let/literal`;
    }
  }
  for (const [index, { actions }] of cases.entries()) {
    for (const [step, { args: { projectId } }] of actions.entries()) {
      if (projectId !== PERSONAL_REVIEW_SAMPLE_PROJECT && !owned.get(projectId, owner))
        return `/cases/${index}/actions/${step}/args/projectId`;
    }
  }
  return null;
}

// A stored revision must already have been matched to its proof by the caller.
export function preparePersonalReview(artifactBytes) {
  const binding = bindModel(reviewModel, {});
  if (binding.diagnostic || !binding.boundModel) throw new Error('The Personal review model is unavailable.');
  const program = prepareProgram(artifactBytes, binding.boundModel);
  if (program.diagnostic || !program.prepared) throw new Error('The Personal review revision is unavailable.');
  return async (id, input, deadline, signal) => {
    signal?.throwIfAborted();
    const outcome = await invokeProgram(program.prepared, input, {
      bindings: {}, requestKey: Object.freeze(Object.create(null)), event: { id: randomUUID(), source: id }, deadline,
    });
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() < deadline.expiresAtMs && outcome.classification === 'COMPLETED'
        && Array.isArray(outcome.effects) && outcome.effects.length === 0) return outcome.result;
  };
}

// The caller prepares one checked revision and supplies its exact ordered sections.
// Only a successfully validated runtime outcome supplies a result here.
export async function evaluatePersonalReview({ snapshot, sections, evaluate, authorize, deadline, signal }) {
  if (!validSections(sections)) throw new Error('Review sections are unavailable.');
  const byId = new Map(sections.map(({ id, label }) => [id, { id, label, tasks: [] }]));
  let shown = 0, hidden = 0, failed = 0;
  for (const [index, task] of snapshot.tasks.entries()) {
    // Capability-free calls can settle in microtasks. Let requests and disconnects run between batches.
    if (index % 16 === 0) await nextTurn();
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() >= deadline.expiresAtMs) break;
    authorize();
    const { id, title, projectName, projectId, status, tags, hasDueDate, priority } = task;
    let result;
    try {
      const reviewStatus = status === 'open' ? 'OPEN' : status === 'completed' ? 'COMPLETED' : undefined;
      result = await evaluate(id, { projectId, status: reviewStatus, tags, hasDueDate, priority }, deadline, signal);
    } catch {
      failed++;
      continue;
    }
    signal?.throwIfAborted();
    const section = result && byId.get(result.sectionId);
    if (deadline.clock.nowMs() >= deadline.expiresAtMs || !validPersonalReviewResult(result)) failed++;
    else if (!result.visible) hidden++;
    else if (!section) failed++;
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
