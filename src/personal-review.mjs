import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { bindModel, invokeProgram, prepareProgram, validTextMatchSettings } from '@keir/runtime-node';
import { evaluateReviewCollection, validCollection } from '@keir/authoring/review-collection';
import { compareReviewCollections } from '@keir/authoring/review-comparison';
import { fromBinary } from '@bufbuild/protobuf';
import { CheckedExprSchema } from '@bufbuild/cel-spec/cel/expr/checked_pb.js';

const reviewModel = readFileSync(new URL('../extensions/personal-review/dcm.json', import.meta.url));
export const PERSONAL_REVIEW = 'PersonalReview';
export const PERSONAL_REVIEW_SAMPLE_PROJECT = 'example-personal-project';
export const PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT = 'another-example-personal-project';
export const reviewProjectNameKey = name => name.normalize('NFC').toLowerCase();
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const reviewText = value => typeof value === 'string' && value.trim() && value.isWellFormed() && Buffer.byteLength(value) <= 256;
const collectionFields = Object.freeze({
  collation: 'utf16-code-unit',
  groups: Object.freeze(['project']),
  sort: Object.freeze({ priority: 'integer', dueAt: 'integer', completedAt: 'integer', title: 'text' }),
  maxPerGroup: 20,
});
const priorityRank = Object.freeze({ high: 0, normal: 1, low: 2 });
export const personalCollectionDeclaration = Object.freeze({
  entrypoint: PERSONAL_REVIEW, operation: 'tasks.reviewCollection', visibleField: 'visible', reasonField: 'reason', fields: collectionFields,
});
export const rankedCollectionDeclaration = Object.freeze({
  ...personalCollectionDeclaration,
  fields: Object.freeze({ ...collectionFields,
    sort: Object.freeze({ ...collectionFields.sort, clientRank: 'integer' }),
    outputFields: Object.freeze({ clientRank: 'clientRank' }),
  }),
});

export const validRankingSettings = value => !!value && Object.keys(value).length === 3
  && Array.isArray(value.terms) && value.terms.length <= 8
  && validTextMatchSettings(value.terms, value.mode, value.ignoreCase);

export function validPersonalReviewResult(result, ranked = false) {
  if (!result || Object.keys(result).length !== (ranked ? 4 : 3)
      || ranked && !['0', '1'].includes(result.clientRank)) return false;
  return result.visible === false ? result.sectionId === '' && result.reason === '' && (!ranked || result.clientRank === '1')
    : result.visible === true && Boolean(reviewText(result.sectionId) && reviewText(result.reason));
}

function validSections(sections) {
  return Array.isArray(sections) && sections.length > 0 && sections.length <= 16
    && sections.every(section => section && Object.keys(section).length === 2
      && reviewText(section.id) && section.id === section.id.trim() && Buffer.byteLength(section.id) <= 64
      && reviewText(section.label) && section.label === section.label.trim() && Buffer.byteLength(section.label) <= 120)
    && new Set(sections.map(({ id }) => id)).size === sections.length;
}

export function validPersonalReviewView(view, ranked = false) {
  return !!view && view.entrypoint === PERSONAL_REVIEW && view.sectionField === 'sectionId' && validSections(view.sections)
    && (Object.hasOwn(view, 'collection')
      ? Object.keys(view).length === 4 && validCollection(view.collection, ranked ? rankedCollectionDeclaration.fields : collectionFields, view.sections)
        && (!ranked || view.collection.order.some(({ field }) => field === 'clientRank'))
      : !ranked && Object.keys(view).length === 3);
}

// Nominal project constants only enter this capability-free model through typed lets.
function* reviewProjectReferences(programs, cases, params) {
  if (Array.isArray(params?.excludedProjects)) {
    for (const [index, id] of params.excludedProjects.entries()) yield { id, path: `/params/excludedProjects/${index}` };
  }
  for (const [index, program] of programs.entries()) {
    let source;
    try { source = JSON.parse(program.source); }
    catch { yield { path: `/programs/${index}/source` }; continue; }
    if (params === undefined && Array.isArray(source.params?.defaults?.excludedProjects))
      for (const [entry, id] of source.params.defaults.excludedProjects.entries())
        yield { id, path: `/programs/${index}/source/params/defaults/excludedProjects/${entry}` };
    if (!Array.isArray(source?.steps)) {
      yield { path: `/programs/${index}/source/steps` };
      continue;
    }
    for (const [step, statement] of source.steps.entries()) {
      const binding = statement?.let;
      if (binding?.type === 'ProjectId')
        yield { id: binding.literal, path: `/programs/${index}/source/steps/${step}/let/literal` };
    }
  }
  for (const [index, { actions }] of cases.entries()) {
    for (const [step, { operation, args: { projectId } }] of actions.entries()) {
      if (projectId !== PERSONAL_REVIEW_SAMPLE_PROJECT
          && !(operation === personalCollectionDeclaration.operation && projectId === PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT))
        yield { id: projectId, path: `/cases/${index}/actions/${step}/args/projectId` };
    }
  }
}

export function unavailableReviewProject(db, owner, programs, cases, params) {
  const owned = db.prepare("SELECT 1 FROM projects WHERE id=? AND owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL");
  for (const { id, path } of reviewProjectReferences(programs, cases, params)) {
    if (typeof id !== 'string' || !owned.get(id, owner)) return path;
  }
  return null;
}

// These are display labels for the exact saved IDs, never bindings by name.
export function reviewProjectPresentation(db, owner, { programs, cases, params }) {
  const ids = new Set([...reviewProjectReferences(programs, cases, params)].map(({ id }) => id));
  const labels = Object.create(null);
  if (!ids.size) return { labels, unavailable: false };
  const projects = new Map(), counts = new Map();
  const owned = db.prepare("SELECT id,name,deleted_at FROM projects WHERE owner_id=? AND mode='PERSONAL'");
  for (const project of owned.iterate(owner)) {
    if (ids.has(project.id)) projects.set(project.id, project);
    if (project.deleted_at === null) {
      const key = reviewProjectNameKey(project.name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let unavailable = false;
  for (const id of ids) {
    const project = projects.get(id);
    if (!project || project.deleted_at !== null) unavailable = true;
    if (typeof id !== 'string') continue;
    if (!project) labels[id] = 'Unavailable Personal project';
    else if (project.deleted_at !== null) labels[id] = `${project.name} (deleted)`;
    else labels[id] = counts.get(reviewProjectNameKey(project.name)) > 1 ? `${project.name} (project ID ${id})` : project.name;
  }
  return { labels, unavailable };
}

// A stored revision must already have been matched to its proof by the caller.
export function preparePersonalReviewInvocation(artifactBytes, { model = reviewModel, params } = {}) {
  const binding = bindModel(model, {});
  if (binding.diagnostic || !binding.boundModel) throw new Error('The Personal review model is unavailable.');
  const program = params === undefined ? prepareProgram(artifactBytes, binding.boundModel)
    : prepareProgram(artifactBytes, binding.boundModel, params);
  if (program.diagnostic || !program.prepared) throw new Error('The Personal review revision is unavailable.');
  return async (id, input, deadline, signal) => {
    signal?.throwIfAborted();
    const outcome = await invokeProgram(program.prepared, input, {
      bindings: {}, requestKey: Object.freeze(Object.create(null)), event: { id: randomUUID(), source: id }, deadline,
    });
    signal?.throwIfAborted();
    const completed = deadline.clock.nowMs() < deadline.expiresAtMs && outcome.classification === 'COMPLETED'
      && Array.isArray(outcome.effects) && outcome.effects.length === 0;
    return { result: completed ? outcome.result : undefined, configDigest: outcome.configDigest };
  };
}

export function reviewSettingsProjects(db, owner, storedIds) {
  const active = db.prepare("SELECT id FROM projects WHERE owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL ORDER BY name,id")
    .all(owner).map(({ id }) => id);
  const available = new Set(active);
  const ids = [...new Set([...active, ...storedIds])];
  const { labels } = reviewProjectPresentation(db, owner, { programs: [], cases: [], params: { excludedProjects: ids } });
  return ids.map(id => ({ id, name: labels[id], available: available.has(id) }));
}

// Follow the checked bindings reachable from the return, so an unused let
// cannot expose a setting. Ranked controls must be connected to the rank.
export function usedReviewSettings(bytes, output) {
  const artifact = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!artifact.params) return new Set();
  const binds = new Map(artifact.steps.map(step => [step.id, step.value]));
  const pending = output ? [artifact.return.fields[output]] : Object.values(artifact.return.fields);
  const seen = new Set(), fields = new Set();
  function inspect(node) {
    const kind = node?.exprKind, value = kind?.value;
    if (kind?.case === 'selectExpr') {
      if (value.operand?.exprKind?.case === 'identExpr' && value.operand.exprKind.value.name === 'params') fields.add(value.field);
      inspect(value.operand);
    }
    if (kind?.case === 'callExpr') value.args.forEach(inspect);
  }
  while (pending.length) {
    const { expr } = pending.pop() ?? {};
    if (!expr || seen.has(expr)) continue;
    seen.add(expr);
    const checked = fromBinary(CheckedExprSchema, Buffer.from(artifact.expressions[expr].checked, 'base64'));
    inspect(checked.expr);
    for (const { name } of Object.values(checked.referenceMap)) {
      if (binds.has(name)) pending.push(binds.get(name));
    }
  }
  return fields;
}
export const usesReviewSettings = bytes => usedReviewSettings(bytes).has('excludedProjects');

export function preparePersonalReview(artifactBytes, options) {
  const invoke = preparePersonalReviewInvocation(artifactBytes, options);
  const ranked = JSON.parse(options?.model ?? reviewModel).domain.version === '3';
  return async (id, { title, ...input }, deadline, signal) => {
    const { result, configDigest } = await invoke(id, ranked ? { ...input, title } : input, deadline, signal);
    return configDigest === options?.configDigest ? result : undefined;
  };
}

// Classify a single side against its exact reviewed sections. The caller owns
// the shared snapshot, authorization and deadline for the read.
export function personalReviewReader(sections, evaluate, ranked = false) {
  if (!validSections(sections)) throw new Error('Review sections are unavailable.');
  const sectionIds = new Set(sections.map(({ id }) => id));
  return async (task, deadline, signal) => {
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() >= deadline.expiresAtMs) return { state: 'UNPROCESSED' };
    const { id, title, projectId, status, tags, hasDueDate, priority } = task;
    const reviewStatus = status === 'open' ? 'OPEN' : status === 'completed' ? 'COMPLETED' : undefined;
    let result;
    try { result = await evaluate(id, { projectId, status: reviewStatus, tags, hasDueDate, priority, ...(ranked && { title }) }, deadline, signal); }
    catch { /* A runtime failure is not a hidden result. */ }
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() >= deadline.expiresAtMs || !validPersonalReviewResult(result, ranked)) return { state: 'FAILED' };
    if (!result.visible) return { state: 'HIDDEN' };
    const { sectionId, reason } = result;
    return sectionIds.has(sectionId)
      ? { state: 'SHOWN', sectionId, reason, sortKey: [title, id], ...(ranked && { output: result }) } : { state: 'FAILED' };
  };
}

// Collection metadata is part of the authorized host snapshot, never runtime input.
export function evaluatePersonalReviewCollection({ snapshot, view, evaluate, authorize, assertCurrent, deadline, signal }) {
  const ranked = view.collection.order.some(({ field }) => field === 'clientRank');
  const read = personalReviewReader(view.sections, evaluate, ranked);
  return evaluateReviewCollection({
    snapshot: { records: snapshot.tasks, complete: !snapshot.truncated }, maxRecords: 250,
    sections: view.sections, collection: view.collection, declarations: ranked ? rankedCollectionDeclaration.fields : collectionFields,
    authorize, assertCurrent, deadline, signal,
    async evaluate(task, deadline, signal) {
      const outcome = await read(task, deadline, signal);
      if (outcome.state !== 'SHOWN') return outcome;
      return {
        ...outcome,
        group: { id: task.projectId, label: task.projectName },
        keys: {
          title: task.title,
          priority: priorityRank[task.priority],
          dueAt: task.dueAt === null ? null : Date.parse(task.dueAt),
          completedAt: task.completedAt === null ? null : Date.parse(task.completedAt),
        },
      };
    },
  });
}

export async function comparePersonalReviewCollections(options, live, draft) {
  const { signal, deadline } = options;
  const { clock, expiresAtMs } = deadline ?? {};
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0 || typeof clock?.nowMs !== 'function')
    throw new TypeError('Invalid comparison deadline.');
  const readClock = clock.nowMs.bind(clock);
  let last = 0, invalidClock = false;
  const nowMs = () => {
    if (invalidClock) throw new TypeError('Invalid comparison clock.');
    try {
      const time = readClock();
      if (!Number.isSafeInteger(time) || time < last) throw new TypeError('Invalid comparison clock.');
      last = time;
      return time;
    } catch (error) {
      invalidClock = true;
      throw error;
    }
  };
  const pairedDeadline = Object.freeze({ clock: Object.freeze({ nowMs }), expiresAtMs });
  const check = (guard, message) => async () => {
    signal?.throwIfAborted();
    if (await guard() === false) throw new Error(message);
    signal?.throwIfAborted();
  };
  const assertCurrent = check(options.assertCurrent, 'The comparison snapshot is no longer current.');
  const authorize = check(options.authorize, 'The comparison is no longer authorized.');
  const evaluate = ({ view, sections, evaluate }) => evaluatePersonalReviewCollection({
    ...options, deadline: pairedDeadline, assertCurrent, authorize, evaluate, view: view ?? { sections,
      collection: { groupBy: null, order: [{ field: 'title', direction: 'asc', missing: 'last' }], limit: null },
    },
  });
  const [left, right] = await Promise.all([evaluate(live), evaluate(draft)]);
  await assertCurrent();
  await authorize();
  const comparison = compareReviewCollections(left, right);
  return { left, right, ...comparison, definitive: nowMs() < expiresAtMs && comparison.definitive };
}

// Traverse each task once and give both versions the same overall deadline.
export async function evaluatePersonalReviewPair({ snapshot, live, draft, authorize, deadline, signal }) {
  const readLive = personalReviewReader(live.sections, live.evaluate);
  const readDraft = personalReviewReader(draft.sections, draft.evaluate);
  const pairs = [];
  for (const [index, task] of snapshot.tasks.entries()) {
    if (index % 16 === 0) await nextTurn();
    signal?.throwIfAborted();
    authorize();
    const liveSide = await readLive(task, deadline, signal);
    authorize();
    const draftSide = await readDraft(task, deadline, signal);
    pairs.push({ id: task.id, live: liveSide, draft: draftSide });
  }
  signal?.throwIfAborted();
  authorize();
  const incomplete = pairs.some(({ live, draft }) => live.state === 'UNPROCESSED' || draft.state === 'UNPROCESSED');
  return { pairs, truncated: snapshot.truncated || incomplete };
}

export async function evaluatePersonalReview({ snapshot, sections, evaluate, authorize, deadline, signal }) {
  const read = personalReviewReader(sections, evaluate);
  const byId = new Map(sections.map(({ id, label }) => [id, { id, label, tasks: [] }]));
  let shown = 0, hidden = 0, failed = 0;
  for (const [index, task] of snapshot.tasks.entries()) {
    // Capability-free calls can settle in microtasks. Let requests and disconnects run between batches.
    if (index % 16 === 0) await nextTurn();
    signal?.throwIfAborted();
    if (deadline.clock.nowMs() >= deadline.expiresAtMs) break;
    authorize();
    const result = await read(task, deadline, signal);
    if (result.state === 'UNPROCESSED') break;
    if (result.state === 'FAILED') failed++;
    else if (result.state === 'HIDDEN') hidden++;
    else {
      const { id, title, projectName } = task;
      byId.get(result.sectionId).tasks.push({ id, title, projectName, reason: result.reason });
      shown++;
    }
  }
  signal?.throwIfAborted();
  authorize();
  const scanned = shown + hidden + failed;
  for (const section of byId.values()) section.tasks.sort((a, b) => compareText(a.title, b.title) || compareText(a.id, b.id));
  return { scanned, shown, hidden, failed, truncated: snapshot.truncated || scanned < snapshot.tasks.length, sections: [...byId.values()] };
}

export async function evaluatePersonalReviewPresentation({ view, ...options }) {
  if (!view?.collection) return evaluatePersonalReview({ ...options, sections: view?.sections ?? options.sections });
  const result = await evaluatePersonalReviewCollection({ ...options, view });
  return personalCollectionPresentation(options.snapshot, result);
}

export function personalCollectionPresentation(snapshot, result) {
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  const groups = result.groupBy === null ? result.groups : result.groups.toSorted((a, b) =>
    compareText(a.label, b.label) || compareText(a.id, b.id));
  return { scanned: result.scanned, shown: result.displayed, hidden: result.hidden, failed: result.failed,
    truncated: !result.definitive, matched: result.matched, belowCutoff: result.belowCutoff,
    ...(snapshot.truncated && { scanLimit: snapshot.tasks.length }),
    sections: groups.map(({ id, label, matched, shown }) => ({ id, label, matched,
      tasks: shown.map(id => {
        const { title, projectName } = tasks.get(id);
        return { id, title, projectName, reason: result.reasons.get(id) };
      }),
    })),
  };
}
