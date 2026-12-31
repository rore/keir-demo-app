import { digest, json, personalReviewDefinition, sharedBeforeCompleteDefinition, sharedBeforeCreateDefinition,
  sharedCompletionDefinition, sharedCreatedDefinition } from './extension-catalog.mjs';
import { PERSONAL_REVIEW, PERSONAL_REVIEW_SAMPLE_PROJECT, PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT, reviewProjectNameKey } from './personal-review.mjs';

function definitionsFor(target, legacyPrepared) {
  const scope = target.split(':', 1)[0];
  const definitions = [sharedBeforeCreateDefinition(scope), sharedCreatedDefinition(scope, '2'),
    sharedCompletionDefinition(scope, '6')];
  if (scope === 'TEAM') {
    definitions.push(sharedBeforeCompleteDefinition(scope));
    if (!legacyPrepared) {
      definitions.push(sharedCreatedDefinition(scope));
      for (const version of ['5', '4', '3', '2', '1']) definitions.push(sharedCompletionDefinition(scope, version));
    }
  }
  return definitions;
}

// Publish a bounded subset of the native definitions. The scoped turn authorizes
// the target before every read; the catalog contains declarations, not task data.
export function daymarkFeasibilityCatalog({ target, legacyPrepared, personalReview, retainedReview = false, rankedReview }) {
  const definitions = personalReview
    ? [...(rankedReview === true ? [] : [personalReviewDefinition(!retainedReview)]),
      ...(!retainedReview && rankedReview !== false ? [personalReviewDefinition(true, true)] : [])]
    : definitionsFor(target, legacyPrepared);
  const entries = definitions.map(({ dcmBytes, pins }) => {
    const { format, domain, types, entrypoints, capabilities, params } = JSON.parse(dcmBytes);
    return { model: pins.modelRef, format, domain, types, entrypoints, capabilities, ...(params !== undefined && { params }) };
  });
  return { snapshot: digest(json(entries)).slice(7), status: 'PARTIAL', entries };
}

export function daymarkPublishedDefinition(target, model, entrypoint) {
  if (target.startsWith('PERSONAL:')) {
    if (entrypoint === PERSONAL_REVIEW) return [personalReviewDefinition(), personalReviewDefinition(true), personalReviewDefinition(true, true)]
      .find(({ pins }) => pins.modelRef.digest === model);
  }
  return definitionsFor(target).find(({ pins }) => pins.modelRef.digest === model && pins.hook === entrypoint);
}

export function daymarkTeamMembers(db, projectId) {
  return db.prepare('SELECT user_id AS id,role FROM project_members WHERE project_id=? ORDER BY user_id LIMIT 33').all(projectId);
}

// Match only complete names in the person's current request. Never publish the project list.
export function mentionedPersonalReviewProjects(db, actor, text) {
  const requested = reviewProjectNameKey(text);
  const adjacent = String.raw`[\p{L}\p{M}\p{N}\p{Pc}\p{Pd}]`;
  const matches = new Map();
  const projects = db.prepare("SELECT id,name FROM projects WHERE owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL");
  for (const { id, name } of projects.iterate(actor)) {
    const key = reviewProjectNameKey(name);
    if (!key || !requested.includes(key) || !new RegExp(`(?<!${adjacent})${RegExp.escape(key)}(?!${adjacent})`, 'u').test(requested)) continue;
    // Identical names after normalization are ambiguous even if their capitalization differs.
    if (matches.has(key)) matches.set(key, null);
    else matches.set(key, { name, projectId: id });
    if (matches.size > 8) return { matched: [], ambiguous: [], tooMany: true };
  }
  return { matched: [...matches.values()].filter(Boolean), ambiguous: [...matches].filter(([, match]) => !match).map(([name]) => name) };
}

// The names a person sees in place of the exact IDs a rule can hold.
export function daymarkNames(db, { actor, target }) {
  const team = target.startsWith('TEAM:'), id = target.slice(target.indexOf(':') + 1);
  const named = rows => Object.fromEntries(rows.map(({ id, name }) => [id, name]));
  return {
    UserId: named(team ? db.prepare('SELECT u.id,u.name FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=?').all(id) : []),
    ProjectId: named(team ? db.prepare('SELECT id,name FROM projects WHERE id=?').all(id)
      : db.prepare("SELECT id,name || iif(deleted_at IS NULL,'',' (deleted)') AS name FROM projects WHERE owner_id=? AND mode='PERSONAL'").all(actor)),
  };
}

export const TEAM_SAVE_THEN_CLEAR_DUE = 'tasks.saveThenClearDue';

// Readable names for what the examples show. They only change how a page reads: the examples, their check and the assistant keep the exact names.
export function daymarkExampleWords(db, scope) {
  if (scope.personalReview) return {
    operations: { 'tasks.review': 'Review a sample task', 'tasks.reviewCollection': 'Review a sample task' },
    fields: { projectId: 'project', status: 'status', tags: 'tags', hasDueDate: 'has a due date', priority: 'priority',
      visible: 'shown', sectionId: 'section', reason: 'reason', clientRank: 'client-work rank' },
    outcome: { visible: { true: 'shown', false: 'hidden' }, sectionId: true, reason: true },
  };
  const people = daymarkNames(db, scope).UserId, priority = { low: 'low', normal: 'normal', high: 'high' };
  const status = { OPEN: 'open', COMPLETED: 'completed', NOT_SAVED: 'not saved' };
  return {
    operations: { 'tasks.add': 'Add a task', 'tasks.save': 'Add a task', 'tasks.complete': 'Complete a task',
      [TEAM_SAVE_THEN_CLEAR_DUE]: 'Add a task, then remove its due date before the after-save rule runs' },
    fields: { title: 'title', notes: 'notes', priority: 'priority', tags: 'tags', dueAt: 'due date', by: 'done by', savedStep: 'task from step',
      statusCode: 'result', taskSaved: 'task saved', message: 'message shown', status: 'task is', effect: 'what the rule did', linked: 'new task is linked',
      createdTitle: 'new task', createdDetails: 'new task details', 'createdDetails.assigneeId': 'new task, assigned to', 'createdDetails.dueAt': 'new task, due date',
      'createdDetails.notes': 'new task, notes', 'createdDetails.priority': 'new task, priority', 'createdDetails.tags': 'new task, tags' },
    values: { by: people, 'createdDetails.assigneeId': people, priority, 'createdDetails.priority': priority, status,
      statusCode: { 200: 'accepted', 201: 'accepted', 403: 'not allowed', 422: 'stopped by a rule' },
      effect: { NONE: 'nothing', UPDATED: 'changed this task', CREATED: 'created a task' } },
    // The few facts that say how a step turned out, in reading order. Every fact stays in the exact details.
    outcome: { statusCode: { 403: 'not allowed', 422: 'stopped by a rule' }, status: { NOT_SAVED: 'not saved' }, taskSaved: { false: 'not saved' },
      effect: { UPDATED: 'changed this task', CREATED: 'created a task' }, createdTitle: true, 'createdDetails.assigneeId': 'assigned to', linked: { true: 'linked to this task' }, message: true },
    // What the person's own action did. The rule's effect is named after it, so the two are never confused.
    done: { 'tasks.add': { taskSaved: { true: 'saved' } }, 'tasks.save': { status: { OPEN: 'saved', COMPLETED: 'saved' } },
      [TEAM_SAVE_THEN_CLEAR_DUE]: { status: { OPEN: 'saved, then due date removed' } }, 'tasks.complete': { status: { COMPLETED: 'completed' } } },
    unchanged: { effect: { NONE: 'no other change' } },
  };
}

// How the isolated examples run.
export function daymarkCaseFacts({ target, personalReview }) {
  if (personalReview) return {
    operations: 'With view.collection, every case must include collectionExpected and every action must use tasks.reviewCollection, even for a case that only shows visibility. Without view.collection, use tasks.review and omit collectionExpected. Each action evaluates one supplied sample task without reading or changing saved tasks.',
    facts: 'Expect the exact visible, sectionId and reason. Hidden tasks return false and two empty strings. Visible tasks return a reviewed section ID and a reason. With the ranked model also expect clientRank as a string: "0" only for a visible task whose title matches, "1" otherwise. Every hidden task has rank "1", even if its title matches.',
    start: 'Use an empty initial state.',
    sampleProject: `Use ${PERSONAL_REVIEW_SAMPLE_PROJECT} for ordinary sample tasks. Use ${PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT} for a second synthetic collection group. Never use these IDs as program literals or settings.`,
    completionTime: 'In collection examples, supply a completion time for every completed task. Use null only for open tasks.',
    collection: 'For grouping, include matches from at least two groups. For a limit, include more matches than the limit in one group. For each sort key, include examples where reversing that key alone changes the displayed order within one group or section. For collectionExpected.groups, use the example order: list only project groups with matches, by ascending group ID. For fixed sections, list all sections in declared order, including empty sections. Use exact group IDs and list the exact displayed action IDs in order within each group.',
  };
  const team = target.startsWith('TEAM:');
  return {
    operations: 'tasks.add works only when TaskBeforeCreate is the only program; it can also put an earlier task in place. With other programs use tasks.save and tasks.complete.',
    start: `Each case starts with an empty project${team ? ' and its current members' : ''}. Tasks saved by earlier actions in the same case are present for later ones.`,
    programs: 'Only the programs in this proposal run. Without a TaskCreated program, saving a task has effect NONE; the same holds for completing.',
    times: 'Every task is added at 2026-01-02T03:04:05.678Z and completed at 2026-01-02T04:04:05.678Z. An exact relative due date follows from these. Times have this UTC form.',
    facts: `Facts describe the task after the rule has finished, so tasks.save and tasks.complete show any change the rule made to it. A completed task still shows the priority, tags and due date it had before, whether or not a rule covers it.`,
    failures: 'Every write is confirmed, so a failed or uncertain write is an unverified limit.',
    message: 'An empty text when the action succeeds. When a rule declines it, exactly the message that rule returns.',
    createdDetails: `Describes only a task that the rule created during this action. If the rule created none, createdDetails has no fields and createdTitle is an empty text. If it created one, all fields are present, with an empty text for no ${team ? 'notes, due date or assignee. linked is true only when the program supplied parentTaskId' : 'notes or due date'}.`,
    ...(team && {
      timingExample: `${TEAM_SAVE_THEN_CLEAR_DUE} saves a dated task and clears the date before TaskCreated runs.`,
      statusCode: '201 for a saved task, 200 for a completed task, 422 when a rule declines the action, 403 when that member may not complete the task. A declined save has status NOT_SAVED, an empty dueAt and the tags exactly as written in args; a declined completion leaves the task OPEN.',
    }),
  };
}
