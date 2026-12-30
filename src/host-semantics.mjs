import { AppError } from './data.mjs';
import { PREPARED_MINI_APP } from './mini-app-preparation.mjs';
import { daymarkFeasibilityCatalog } from './feasibility-catalog.mjs';
import { PERSONAL_REVIEW } from './personal-review.mjs';

// What Daymark's events and operations mean, resolved for one scope. Format: Core docs/specs/host-semantics.md.
// State what is true, never what to propose. Raise the version when a guarantee changes, not for wording,
// and say whether programs written for each earlier version still get what they rely on.
// Version 0 is work saved before versions were recorded. Its guarantees are the ones described here.
const VERSION = 1, COMPATIBLE = [0], INCOMPATIBLE = [];
// The original label remains part of the authenticated semantics on saved offers.
const reviewLabel = 'Show tasks in Weekly review';

const writeOutcomes = (confirmed, none, unknown) => ({ CONFIRMED: confirmed, NONE: none, UNKNOWN: unknown });
const relationship = (kind, from, to, fact, sameObject, condition, holds, otherwise, scope) => ({ kind, from, to, fact, sameObject, condition, holds, ...(otherwise && { otherwise }), ...scope });

const priorities = { values: { low: 'low', normal: 'normal', high: 'high' } };
const tags = { label: 'the task’s tags', means: 'Tags are saved in lowercase without surrounding spaces, and must match exactly.',
  contains: { true: 'this task is tagged {#item}', false: 'this task is not tagged {#item}' } };
const presence = {
  hasNotes: { label: 'whether the task has notes', means: 'Notes that contain only spaces or line breaks count as no notes.', values: { true: 'the task has notes', false: 'the task has no notes' } },
  hasDueDate: { label: 'whether the task has a due date', values: { true: 'the task has a due date', false: 'the task has no due date' } },
};
// How each field reads to a person, and what it means where the name does not say it.
function taskFields(team) {
  const under = (id, fields) => Object.fromEntries(Object.entries(fields).map(([name, field]) => [`${id}.${name}`, typeof field === 'string' ? { label: field } : field]));
  const task = { projectId: 'the task’s project', priority: { label: 'the task’s priority', ...priorities }, tags, ...presence, message: 'message' };
  return {
    ...under('TaskBeforeCreate', task),
    ...under('TaskCreated', { taskId: 'this task', occurredAt: 'the time the task was added' }),
    ...(team && under('TaskBeforeComplete', { ...task, title: 'the task’s title', taskId: 'this task', creationEventId: 'the moment this task was added' })),
    ...under('TaskCompleted', { taskId: 'this task', occurredAt: 'the time the task was completed' }),
    ...under('tasks.get', { taskId: 'task', id: 'this task', title: 'the task’s title', projectId: 'the task’s project', priority: { label: 'the task’s priority', ...priorities },
      status: { label: 'the task’s status', values: { OPEN: 'open', COMPLETED: 'completed' } }, tags, dueAt: 'the task’s due date' }),
    ...under('tasks.openMatch', { projectId: 'project', title: 'title',
      matches: { label: 'whether an open task has the title {title}', means: 'The title must match exactly, including letter case. Completed tasks do not count.',
        values: { true: 'an open task has the title {title}', false: 'no open task has the title {title}' } } }),
    ...under('tasks.create', { projectId: 'project', title: 'title', notes: 'notes', tagsText: 'tags', priority: { label: 'priority', ...priorities }, dueAt: 'due', id: 'the new task',
      ...(team && { assigneeId: 'assigned to', parentTaskId: 'linked to' }) }),
    ...under('tasks.update', { priority: { label: 'priority', ...priorities }, dueAt: 'due date', clearDue: 'remove the due date', addTag: 'add the tag', id: 'this task' }),
    ...(team && under('tasks.linkedTask', { parentTaskId: 'task', originEventId: 'created when',
      status: { label: 'the linked task', means: 'The task that a rule created and linked when this one was added.', values: { OPEN: 'open', COMPLETED: 'completed', MISSING: 'missing' } } })),
  };
}

// The published domains depend only on the kind of scope, and building them reads and hashes every model. Access, definitions and compatibility are still checked on every use.
const publishedDomains = new Map();
function domainsFor(target) {
  const scope = target.split(':', 1)[0];
  if (!publishedDomains.has(scope)) publishedDomains.set(scope, Object.freeze([...new Map(daymarkFeasibilityCatalog({ target }).entries
    .map(({ domain: { id, version } }) => [`${id}/${version}`, Object.freeze({ id, version })])).values()]));
  return publishedDomains.get(scope);
}

export function daymarkSemantics({ target, personalReview, retainedReview, rankedReview }) {
  const offersRanking = !retainedReview && rankedReview !== false;
  if (personalReview) return {
    format: 'keir-host-semantics/1', version: offersRanking ? 3 : 2, compatibleWith: offersRanking ? [VERSION, 2] : [VERSION], incompatibleWith: [],
    domains: daymarkFeasibilityCatalog({ target, personalReview, retainedReview, rankedReview }).entries.map(({ domain }) => domain),
    events: { [PERSONAL_REVIEW]: {
       label: reviewLabel, when: 'Evaluates each available Personal task when the person opens the review.',
      startedBy: 'A person reading their Personal review.', failure: 'The task is counted as failed.',
      input: 'Only the task’s project ID, status, tags, due-date presence and priority, across authorized Personal projects.',
      result: 'Visible tasks have an exact section ID and a reason. Hidden tasks have empty strings for both.',
    } },
    operations: {}, relationships: [],
    fields: {
      'PersonalReview.projectId': { label: 'the task’s project' },
      'PersonalReview.status': { label: 'the task’s status', values: { OPEN: 'open', COMPLETED: 'completed' } },
      'PersonalReview.tags': { ...tags, means: `An empty tags list means the task has no tags. ${tags.means}` },
      'PersonalReview.hasDueDate': presence.hasDueDate,
      ...(!retainedReview && { 'PersonalReview.params.excludedProjects': { label: 'excluded Personal projects',
         means: 'Make visibility use the editable exclusion list, even when it starts empty. Hide every task in an excluded project, including completed tasks. Leave other projects unchanged. Declaring an empty default alone does not make settings editable.' } }),
      ...(offersRanking && {
        'PersonalReview.title': { label: 'the task’s title', means: 'Only the ranked model receives a title. An oversize title is unavailable for ranking.' },
        'PersonalReview.clientRank': { label: 'client-work rank' },
        'PersonalReview.params.terms': { label: 'search terms' },
        'PersonalReview.params.mode': { label: 'match mode' },
        'PersonalReview.params.ignoreCase': { label: 'case handling', values: { true: 'case is ignored', false: 'case matters' } },
      }),
      'PersonalReview.priority': { label: 'the task’s priority', ...priorities },
      'PersonalReview.visible': { label: 'shown', values: { true: 'shown', false: 'hidden' } },
      'PersonalReview.sectionId': { label: 'section' }, 'PersonalReview.reason': { label: 'reason' },
    },
    limits: [
      'The view never changes tasks. Without a collection, tasks within each saved section sort by title then task ID.',
      'An open task’s deadline is its due date. The evaluator sees only whether it is set. Collection ordering uses the actual due date independently of evaluation. Daymark has no planned start date.',
      'Collections can sort priority, due date, completion time and title and can group by project. High, normal and low are ranks 0, 1 and 2. Most recent completions sort by completion time descending.',
      'Every completed task has a completion time. Only open tasks lack one. If the view hides open tasks, use missing last for completion time without asking; missing placement cannot change the result.',
      'A view grouped by project uses exactly one section. Daymark displays only projects with matching tasks, by ascending project name, then ascending project ID for equal names. This order is fixed; the view’s sort keys only order tasks within each group.',
      'Fixed sections appear in the order you list them. Sort keys order tasks only within a section or project group. Leave out a key already fixed there. For priority and due-date order, either list High, Normal and Low sections in that order and sort by due date within each, or use one section sorted by priority rank then due date.',
      'When all requested collection sort keys tie, Daymark automatically uses ascending task ID. Use this default without asking for another sort key unless the person requests one.',
      'Collection views check up to 250 available Personal tasks, including completed tasks. When the scan is incomplete, the view cannot confirm the full order or which tasks make the cutoff.',
      ...(offersRanking ? ['Use the version 3 Personal review model only when the person asks to order by text matches. Include clientRank (ascending for matches first) within the requested sections. Use the projected title and declared terms, mode and ignoreCase. Return the Integer 0 for a visible match and 1 otherwise, including when hidden. The checked example sees that exact output as "0" or "1". Supply the example title as collection.keys.title only; do not supply clientRank in collection.keys. For other reviews use the version 2 model.'] : []),
      'For named projects, projectReferences contains only authorized matches to the current request. Ambiguous names have no resolved ID; tooMany means the request exceeded the named-project lookup limit.',
      ...(!retainedReview ? ['A retainedTaskView in prior is an older saved view. To make its exclusions editable, use the current configured model and retain its behavior and examples except where the person asks for changes.'] : []),
    ],
  };
  const team = target.startsWith('TEAM:'), domains = domainsFor(target);
  const report = 'The result is only a report and cannot undo the action. CREATED means tasks.create ran, UPDATED means tasks.update ran, and NO_OP means neither ran.';
  const unedited = 'Until a person or a rule changes it.', unchanged = 'The task still has the values from before the change.';
  return {
    format: 'keir-host-semantics/1', version: team ? 2 : VERSION,
    compatibleWith: team ? [0, 1] : COMPATIBLE, incompatibleWith: INCOMPATIBLE, domains,
    events: {
      TaskBeforeCreate: { label: 'Before a task is saved', failure: 'The task is not saved.', when: 'Runs before a task is saved.', startedBy: 'A person adding a task, or a rule creating one.',
        input: 'It describes the proposed task, which does not exist yet and has no ID. It does not include the title.',
        result: 'DENY stops the save. A person sees the returned message. ALLOW saves the task and shows no message. If the rule fails, the task is not saved.' },
      TaskCreated: { label: 'After a task is saved', failure: 'The task stays saved. The rule does not run again for it.', when: 'Runs once after a task is saved.', startedBy: 'A person adding a task.',
        input: 'taskId is the task that was added and occurredAt is when.', result: report },
      ...(team && { TaskBeforeComplete: { label: 'Before a task is completed', failure: 'The task stays open.', when: 'Runs before a task is completed.', startedBy: 'A person completing a task that a person added.',
        input: 'It describes the task being completed. taskId is that task and creationEventId is the event that added it.',
        result: 'DENY keeps the task open and shows the person the returned message. ALLOW completes it and shows no message. If the rule fails, the task stays open.' } }),
      TaskCompleted: { label: 'After a task is completed', failure: 'The task stays completed. The rule does not run again for it.', when: 'Runs once after a task is completed.', startedBy: `A person completing a task${team ? ' that a person added' : ''}.`,
        input: 'taskId is the task that was completed and occurredAt is when.', result: report },
    },
    operations: {
      'tasks.get': { label: 'Read the task', does: 'Reads a task as it is now, including the project it is in. dueAt is absent when there is no due date.', appliesTo: 'The task that started the event, named by input.taskId.' },
      'tasks.openMatch': { label: 'Look for an open task by title', does: 'Says whether the project has at least one open task with exactly this title, including letter case. Completed tasks do not count.',
        appliesTo: 'Every task in the named project, including the one that started the event once it is saved.' },
      'tasks.create': { label: 'Create a task', does: `Creates one open task. Omitted fields use the defaults: empty notes, no tags, normal priority, no due date${team ? ', no assignee and no parent' : ''}. tagsText is a comma-separated list.`,
        appliesTo: `A new task in the same project as the task that started the event.${team ? ' assigneeId is the exact ID of a project member. parentTaskId is optional and may only be the task that started the event. With it, people see the two tasks as linked. Without it, the new task is independent.' : ''}`,
        outcomes: writeOutcomes('The new task exists, even if the rule fails afterwards.', 'No task was created. The task that started this stays as it is.', 'The new task may or may not exist.') },
      'tasks.update': { label: 'Change this task', does: 'Changes the named fields. Omitted fields stay as they are. addTag keeps the existing tags, and adding a tag the task already has changes nothing. clearDue accepts only true and cannot be combined with dueAt.',
        appliesTo: 'Only the task that started the event.',
        outcomes: writeOutcomes('The task has the new values, even if the rule fails afterwards.', 'The task stays saved without the change.', 'The change may or may not have been made.') },
      ...(team && { 'tasks.linkedTask': { label: 'Look up the linked task', does: 'Finds this task’s confirmed linked task and reads its status now. MISSING means TaskCreated finished and linked no task. While TaskCreated is still running, or when its create failed or is uncertain, the read fails and the task stays open. After an eligible confirmed failure, a project admin can explicitly save a replacement linked task. The original rule is not run again.',
        appliesTo: 'The task being completed, named by input.taskId and input.creationEventId.' } }),
    },
    fields: taskFields(team),
    relationships: [
      relationship('causality', 'tasks.create', 'TaskBeforeCreate', 'A before-save rule also checks a task that a rule creates. DENY makes that create fail with NONE.', 'The task being created.',
        'A before-save rule is on for the project.', 'While the task is being created.', undefined, team ? { during: 'TaskCreated' } : undefined),
      relationship('causality', 'tasks.create', 'TaskCreated', 'A task created by a rule does not start this event.', 'The task that was created.', 'Always.', 'Always.'),
      ...(team ? ['TaskBeforeComplete', 'TaskCompleted'].map(event =>
        relationship('causality', 'tasks.create', event, 'Completing a task that a rule created does not start this event.', 'The task that was created.', 'Always.', 'For the life of that task.')) : [
        relationship('causality', 'tasks.create', 'TaskCompleted', 'When a person completes a task that a rule created, this event runs for it.', 'The task that was created.',
          'The customization that handles TaskCompleted has no TaskCreated program. If it has both, the event does not run for such a task.', 'For the life of that task.'),
      ]),
      relationship('causality', 'TaskBeforeCreate', 'TaskCreated', 'A denied task is never saved, so TaskCreated does not run for it.', 'The proposed task is the task that would have been added.', 'The decision is DENY.', 'Always.'),
      ...(team ? [relationship('causality', 'TaskBeforeComplete', 'TaskCompleted', 'A denied completion leaves the task open, so TaskCompleted does not run for it.', 'The task being completed.', 'The decision is DENY.', 'Until a later attempt is allowed.')] : []),
      relationship('visibility', 'tasks.update', 'tasks.get', 'A later event for the same task reads the updated priority, tags and due date.', 'The task that started both events.', 'The update was confirmed.', unedited, unchanged, { during: 'TaskCreated', readDuring: 'TaskCompleted' }),
      ...(team ? [
        relationship('visibility', 'tasks.update', 'TaskBeforeComplete', 'The input shows the updated priority and tags, and whether there is a due date.', 'The updated task is the task being completed.', 'The update was confirmed.', unedited, unchanged, { during: 'TaskCreated' }),
        relationship('visibility', 'tasks.create.parentTaskId', 'tasks.linkedTask.status', 'status is OPEN while the linked task is open and COMPLETED once it is completed.', 'The task created with parentTaskId is the one linked to the task being completed.',
          'TaskCreated created it with parentTaskId, and the create was confirmed.', 'From the create, for the life of both tasks.',
           'The task stays open if its link cannot be checked. If an admin saved a verified replacement, the read checks that replacement.', { during: 'TaskCreated' }),
      ] : []),
      ...['TaskCreated', 'TaskCompleted'].map(during => relationship('visibility', 'tasks.create', 'tasks.openMatch.matches', 'matches is true for the title of the new task.', 'A task in the same project with exactly that title.', 'The create was confirmed.', 'While that task is open and keeps that title.',
        'No open task has that title because of this, so a check for the title finds one only if another task has it.', { during, readDuring: 'TaskBeforeCreate', match: { projectId: 'projectId', title: 'title' } })),
      ...(team ? [relationship('causality', 'tasks.create', 'TaskBeforeCreate', 'A before-save rule also checks a task that a rule creates. DENY makes that create fail with NONE.', 'The task being created.',
        'A before-save rule is on for the project.', 'While the task is being created.', undefined, { during: 'TaskCompleted' })] : []),
    ],
    limits: [
      'No event runs at a later time or on a schedule.',
      'Editing a task starts no event.',
      'TaskBeforeCreate receives no title, so a before-save rule cannot compare the title of the new task with other tasks. It can look for an open task with a title that the rule itself names.',
      'Tags are saved in lowercase without surrounding spaces. Comparisons and results see the lowercase form.',
      'A rule that fails after a task was saved or completed is not repeated.',
      ...(team ? [
        'TaskCreated rules read the task as it is when they run. When a successful read lacks a value to copy, the default for a new rule is to leave the task saved and skip only the dependent action. Honor an explicit supported alternative. State the limit in the agreement. Do not treat a failed read as a missing value or weaken an explicit requirement.',
         'Each task keeps the rule version that was on when it was added, for every event. Turning a version on or off changes only tasks added later.',
         'An admin’s replacement linked task must pass the original pinned save check. It starts no follow-up or completion rules of its own.',
        'A Team project holds one customization. A new version of it has exactly the same events as the saved one: none added, none removed.',
      ] : [
        'TaskBeforeCreate cannot be combined with another event in one Personal customization.',
        'When one customization has both TaskCreated and TaskCompleted, each task keeps the version that was on when it was added, for both events.',
        'A new version of a Personal customization has exactly the same events as the saved one: none added, none removed. Another event needs a new customization, which the person can start.',
      ]),
    ],
  };
}

export { semanticsIdentity } from '@keir/authoring/identity';

export function taskViewDisplaySemantics(semantics) {
  const event = semantics?.events?.[PERSONAL_REVIEW];
  if (event?.label !== reviewLabel) return semantics;
  return { ...semantics, events: { ...semantics.events, [PERSONAL_REVIEW]: { ...event, label: 'Show tasks in a Task view' } } };
}

// The same rule as compareSemantics in the Core packet. Turning a customization on must work without that packet.
export function semanticsStatus(source, document) {
  const version = source.semantics?.version ?? 0;
  return version === document?.version ? 'SAME' : document?.compatibleWith.includes(version) ? 'COMPATIBLE'
    : document?.incompatibleWith.includes(version) ? 'INCOMPATIBLE' : 'UNKNOWN';
}
export function requireCompatibleSemantics(source, document) {
  if (['SAME', 'COMPATIBLE'].includes(semanticsStatus(source, document))) return;
  throw Object.assign(new AppError(409, 'What this customization relies on has changed since it was prepared. Prepare a new version before turning it on.'),
    { code: 'SEMANTICS_CHANGED' });
}

// Every customization version that still acts on work: the ones that are on, and older ones that open tasks or unfinished events still use.
// Look at this before releasing a change to the semantics. INCOMPATIBLE and UNKNOWN need a decision first.
export function semanticsInUse(db, semantics = daymarkSemantics, host) {
  const team = db.prepare(`SELECT r.project_id AS subject,r.revision_id AS revisionId,r.source_bundle AS source,
      EXISTS(SELECT 1 FROM team_selections s WHERE s.project_id=r.project_id AND s.revision_id=r.revision_id) AS selected
    FROM team_revisions r JOIN projects live ON live.id=r.project_id AND live.deleted_at IS NULL WHERE json_extract(r.manifest,'$.format')=? AND (
      EXISTS(SELECT 1 FROM team_selections s WHERE s.project_id=r.project_id AND s.revision_id=r.revision_id)
      OR EXISTS(SELECT 1 FROM team_admissions a JOIN tasks t ON t.id=a.source_task_id WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id
        AND (t.status='open' OR a.state IN ('PENDING','STARTED')))
      OR EXISTS(SELECT 1 FROM shared_completion_events c JOIN team_admissions a ON a.event_id=c.root_id
        WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id AND c.state<>'FINISHED'))`).all(PREPARED_MINI_APP)
    .map(row => ({ scope: 'TEAM', ...row }));
  const personal = db.prepare(`WITH selected_revisions AS (
      SELECT owner_id,revision_id FROM extension_selections WHERE revision_id IS NOT NULL
      UNION ALL SELECT owner_id,revision_id FROM personal_review_selections WHERE revision_id IS NOT NULL
    ) SELECT l.extension_id AS subject,r.id AS revisionId,a.suite AS source,
      EXISTS(SELECT 1 FROM selected_revisions s WHERE s.owner_id=r.owner_id AND s.revision_id=r.id) AS selected
    FROM extension_revisions r JOIN extension_revision_links l ON l.revision_id=r.id JOIN extension_authored a ON a.revision_id=r.id
    WHERE json_extract(r.identity,'$.format')=? AND (
      EXISTS(SELECT 1 FROM selected_revisions s WHERE s.owner_id=r.owner_id AND s.revision_id=r.id)
      OR EXISTS(SELECT 1 FROM task_events e LEFT JOIN shared_personal_completion_pins p ON p.event_id=e.event_id JOIN tasks t ON t.id=e.source_task_id
        JOIN projects live ON live.id=t.project_id AND live.deleted_at IS NULL
        WHERE e.owner_id=r.owner_id AND e.revision_id=r.id AND e.revoked_at IS NULL
          AND (e.state IN ('PENDING','STARTED') OR p.event_id IS NOT NULL AND t.status='open')))`).all(PREPARED_MINI_APP)
    .map(row => ({ scope: 'PERSONAL', ...row }));
  return [...team, ...personal].map(({ scope, subject, revisionId, source, selected }) => {
    const target = `${scope}:${subject}`, saved = JSON.parse(source);
    return { scope, subject, revisionId, use: selected ? 'ON' : 'EXISTING_WORK', version: saved.semantics?.version ?? 0,
      status: semanticsStatus(saved, saved.parameters?.hostId ? host?.id === saved.parameters.hostId ? host.semantics?.({ target }) : undefined : semantics({ target })) };
  });
}
