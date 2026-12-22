import { AppError } from './data.mjs';
import { digest, json } from './extension-catalog.mjs';
import { PREPARED_MINI_APP } from './mini-app-preparation.mjs';
import { daymarkFeasibilityCatalog } from './feasibility-catalog.mjs';

// What Daymark's events and operations mean, resolved for one scope. Format: Core docs/specs/host-semantics.md.
// State what is true, never what to propose. Raise the version when a guarantee changes, not for wording,
// and say whether programs written for each earlier version still get what they rely on.
// Version 0 is work saved before versions were recorded. Its guarantees are the ones described here.
const VERSION = 1, COMPATIBLE = [0], INCOMPATIBLE = [];

const writeOutcomes = (confirmed, none, unknown) => ({ CONFIRMED: confirmed, NONE: none, UNKNOWN: unknown });
const relationship = (kind, from, to, fact, sameObject, condition, holds) => ({ kind, from, to, fact, sameObject, condition, holds });

export function daymarkSemantics({ target }) {
  const team = target.startsWith('TEAM:');
  const domains = [...new Map(daymarkFeasibilityCatalog({ target }).entries.map(({ domain: { id, version } }) => [`${id}/${version}`, { id, version }])).values()];
  const report = 'The result is only a report and cannot undo the action. CREATED means tasks.create ran, UPDATED means tasks.update ran, and NO_OP means neither ran.';
  const unedited = 'Until a person or a rule changes it.';
  return {
    format: 'keir-host-semantics/1', version: VERSION, compatibleWith: COMPATIBLE, incompatibleWith: INCOMPATIBLE, domains,
    events: {
      TaskBeforeCreate: { when: 'Runs before a task is saved.', startedBy: 'A person adding a task, or a rule creating one.',
        input: 'It describes the proposed task, which does not exist yet and has no ID. It does not include the title.',
        result: 'DENY stops the save. A person sees the returned message. ALLOW saves the task and shows no message. If the rule fails, the task is not saved.' },
      TaskCreated: { when: 'Runs once after a task is saved.', startedBy: 'A person adding a task.',
        input: 'taskId is the task that was added and occurredAt is when.', result: report },
      ...(team && { TaskBeforeComplete: { when: 'Runs before a task is completed.', startedBy: 'A person completing a task that a person added.',
        input: 'It describes the task being completed. taskId is that task and creationEventId is the event that added it.',
        result: 'DENY keeps the task open and shows the person the returned message. ALLOW completes it and shows no message. If the rule fails, the task stays open.' } }),
      TaskCompleted: { when: 'Runs once after a task is completed.', startedBy: `A person completing a task${team ? ' that a person added' : ''}.`,
        input: 'taskId is the task that was completed and occurredAt is when.', result: report },
    },
    operations: {
      'tasks.get': { does: 'Reads a task as it is now, including the project it is in. dueAt is absent when there is no due date.', appliesTo: 'The task that started the event, named by input.taskId.' },
      'tasks.openMatch': { does: 'Says whether the project has at least one open task with exactly this title, including letter case. Completed tasks do not count.',
        appliesTo: 'Every task in the named project, including the one that started the event once it is saved.' },
      'tasks.create': { does: `Creates one open task. Omitted fields use the defaults: empty notes, no tags, normal priority, no due date${team ? ', no assignee and no parent' : ''}. tagsText is a comma-separated list.`,
        appliesTo: `A new task in the same project as the task that started the event.${team ? ' assigneeId is the exact ID of a project member. parentTaskId is optional and may only be the task that started the event. With it, people see the two tasks as linked. Without it, the new task is independent.' : ''}`,
        outcomes: writeOutcomes('The new task exists, even if the rule fails afterwards.', `No task was created. The task that started the event stays as it is.${team ? ' If TaskCreated failed this way, every later tasks.linkedTask read for that task fails, so a rule that makes the read keeps the task open.' : ''}`, 'The new task may or may not exist.') },
      'tasks.update': { does: 'Changes the named fields. Omitted fields stay as they are. addTag keeps the existing tags, and adding a tag the task already has changes nothing. clearDue accepts only true and cannot be combined with dueAt.',
        appliesTo: 'Only the task that started the event.',
        outcomes: writeOutcomes('The task has the new values, even if the rule fails afterwards.', 'The task stays saved without the change.', 'The change may or may not have been made.') },
      ...(team && { 'tasks.linkedTask': { does: 'Finds the task that TaskCreated linked to this one, and reads its status now. MISSING means TaskCreated finished and linked no task. While TaskCreated is still running, or when its create failed or is uncertain, the read fails and the task stays open.',
        appliesTo: 'The task being completed, named by input.taskId and input.creationEventId.' } }),
    },
    relationships: [
      relationship('causality', 'tasks.create', 'TaskBeforeCreate', 'A before-save rule also checks a task that a rule creates. DENY makes that create fail with NONE.', 'The task being created.',
        'A before-save rule is on for the project.', 'While the task is being created.'),
      relationship('causality', 'tasks.create', 'TaskCreated', 'A task created by a rule does not start this event.', 'The task that was created.', 'Always.', 'Always.'),
      ...(team ? ['TaskBeforeComplete', 'TaskCompleted'].map(event =>
        relationship('causality', 'tasks.create', event, 'Completing a task that a rule created does not start this event.', 'The task that was created.', 'Always.', 'For the life of that task.')) : [
        relationship('causality', 'tasks.create', 'TaskCompleted', 'When a person completes a task that a rule created, this event runs for it.', 'The task that was created.',
          'The customization that handles TaskCompleted has no TaskCreated program. If it has both, the event does not run for such a task.', 'For the life of that task.'),
      ]),
      relationship('causality', 'TaskBeforeCreate', 'TaskCreated', 'A denied task is never saved, so TaskCreated does not run for it.', 'The proposed task is the task that would have been added.', 'The decision is DENY.', 'Always.'),
      ...(team ? [relationship('causality', 'TaskBeforeComplete', 'TaskCompleted', 'A denied completion leaves the task open, so TaskCompleted does not run for it.', 'The task being completed.', 'The decision is DENY.', 'Until a later attempt is allowed.')] : []),
      relationship('visibility', 'tasks.update', 'tasks.get', 'A later event for the same task reads the updated priority, tags and due date.', 'The task that started both events.', 'The update was confirmed.', unedited),
      ...(team ? [
        relationship('visibility', 'tasks.update', 'TaskBeforeComplete', 'The input shows the updated priority and tags, and whether there is a due date.', 'The updated task is the task being completed.', 'The update was confirmed.', unedited),
        relationship('visibility', 'tasks.create', 'tasks.linkedTask.status', 'status is OPEN while the linked task is open and COMPLETED once it is completed.', 'The task created with parentTaskId is the one linked to the task being completed.',
          'TaskCreated created it with parentTaskId, and the create was confirmed.', 'From the create, for the life of both tasks.'),
      ] : []),
      relationship('visibility', 'tasks.create', 'tasks.openMatch.matches', 'matches is true for the title of the new task.', 'A task in the same project with exactly that title.', 'The create was confirmed.', 'While that task is open and keeps that title.'),
    ],
    limits: [
      'No event runs at a later time or on a schedule.',
      'Editing a task starts no event.',
      'Finding out whether a new task duplicates another one is not supported, because TaskBeforeCreate receives no title.',
      'Tags are saved in lowercase without surrounding spaces. Comparisons and results see the lowercase form.',
      'A rule that fails after a task was saved or completed is not repeated.',
      ...(team ? [
        'Each task keeps the rule version that was on when it was added, for every event. Turning a version on or off changes only tasks added later.',
        'A Team project holds one customization. A new version of it has exactly the same events as the saved one: none added, none removed.',
      ] : [
        'TaskBeforeCreate cannot be combined with another event in one Personal customization.',
        'When one customization has both TaskCreated and TaskCompleted, each task keeps the version that was on when it was added, for both events.',
        'A new version of a Personal customization has exactly the same events as the saved one: none added, none removed. Another event needs a new customization, which the person can start.',
      ]),
    ],
  };
}

export const semanticsIdentity = document => document ? { version: document.version, digest: digest(json(document)) } : undefined;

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
    FROM team_revisions r WHERE json_extract(r.manifest,'$.format')=? AND (
      EXISTS(SELECT 1 FROM team_selections s WHERE s.project_id=r.project_id AND s.revision_id=r.revision_id)
      OR EXISTS(SELECT 1 FROM team_admissions a JOIN tasks t ON t.id=a.source_task_id WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id
        AND (t.status='open' OR a.state IN ('PENDING','STARTED')))
      OR EXISTS(SELECT 1 FROM shared_completion_events c JOIN team_admissions a ON a.event_id=c.root_id
        WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id AND c.state<>'FINISHED'))`).all(PREPARED_MINI_APP)
    .map(row => ({ scope: 'TEAM', ...row }));
  const personal = db.prepare(`SELECT l.extension_id AS subject,r.id AS revisionId,a.suite AS source,
      EXISTS(SELECT 1 FROM extension_selections s WHERE s.owner_id=r.owner_id AND s.revision_id=r.id) AS selected
    FROM extension_revisions r JOIN extension_revision_links l ON l.revision_id=r.id JOIN extension_authored a ON a.revision_id=r.id
    WHERE json_extract(r.identity,'$.format')=? AND (
      EXISTS(SELECT 1 FROM extension_selections s WHERE s.owner_id=r.owner_id AND s.revision_id=r.id)
      OR EXISTS(SELECT 1 FROM task_events e LEFT JOIN shared_personal_completion_pins p ON p.event_id=e.event_id JOIN tasks t ON t.id=e.source_task_id
        WHERE e.owner_id=r.owner_id AND e.revision_id=r.id AND e.revoked_at IS NULL
          AND (e.state IN ('PENDING','STARTED') OR p.event_id IS NOT NULL AND t.status='open')))`).all(PREPARED_MINI_APP)
    .map(row => ({ scope: 'PERSONAL', ...row }));
  return [...team, ...personal].map(({ scope, subject, revisionId, source, selected }) => {
    const target = `${scope}:${subject}`, saved = JSON.parse(source);
    return { scope, subject, revisionId, use: selected ? 'ON' : 'EXISTING_WORK', version: saved.semantics?.version ?? 0,
      status: semanticsStatus(saved, saved.parameters?.hostId ? host?.id === saved.parameters.hostId ? host.semantics?.({ target }) : undefined : semantics({ target })) };
  });
}
