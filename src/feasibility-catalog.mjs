import { digest, json, sharedBeforeCompleteDefinition, sharedBeforeCreateDefinition,
  sharedCompletionDefinition, sharedCreatedDefinition } from './extension-catalog.mjs';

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
export function daymarkFeasibilityCatalog({ target, legacyPrepared }) {
  const entries = definitionsFor(target, legacyPrepared).map(({ dcmBytes, pins }) => {
    const { format, domain, types, entrypoints, capabilities } = JSON.parse(dcmBytes);
    return { model: pins.modelRef, format, domain, types, entrypoints, capabilities };
  });
  return { snapshot: digest(json(entries)).slice(7), status: 'PARTIAL', entries };
}

export function daymarkPublishedDefinition(target, model, entrypoint) {
  return definitionsFor(target).find(({ pins }) => pins.modelRef.digest === model && pins.hook === entrypoint);
}

export function daymarkTeamMembers(db, projectId) {
  return db.prepare('SELECT user_id AS id,role FROM project_members WHERE project_id=? ORDER BY user_id LIMIT 33').all(projectId);
}

// Facts the frozen models and case schemas cannot carry. The assistant reads them as host declarations;
// they grant nothing, and the native services still decide every result. State what is true, never what to propose.
export function daymarkCatalogNotes({ target }) {
  const team = target.startsWith('TEAM:');
  return {
    events: {
      TaskBeforeCreate: 'Runs when a task is about to be added. The input describes the proposed task, which is not saved yet. It checks tasks that a person adds and tasks that a rule creates. DENY stops the save: a person sees the returned message, and a rule\'s create fails. The message of an ALLOW result is empty.',
      TaskCreated: 'Runs once after a person adds a task. input.taskId is that task and input.occurredAt is when it was added. A task created by a rule does not start this event.',
      TaskCompleted: `Runs once after a person completes a task. input.taskId is that task and input.occurredAt is when it was completed.${team ? ' Completing a task that a rule created does not start it.' : ''}`,
      ...(team && { TaskBeforeComplete: 'Runs when a task is about to be completed. DENY keeps it open and shows the person the returned message. The message of an ALLOW result is empty. Completing a task that a rule created does not start it.' }),
      timing: 'No published event runs at a later time or on a schedule.',
      ...(team && { versions: 'Each task keeps the rule version that was on when it was added, for every event. Turning a version on or off changes only tasks added later.' }),
    },
    capabilities: {
      'tasks.get': 'Reads a task as it is now. input.taskId identifies the task that started the event. Its projectId identifies the project it is in. dueAt is absent when there is no due date.',
      'tasks.openMatch': 'matches is true when the project has at least one open task with exactly this title, including letter case. Completed tasks do not count. After a task is added, that task is open and counts too. TaskBeforeCreate receives no title for the proposed task. Finding out whether a new task duplicates another one is not supported.',
      'tasks.create': `Creates one open task in the project. Omitted fields use the defaults: empty notes, no tags, normal priority, no due date${team ? ', no assignee and no parent' : ''}. tagsText is a comma-separated list.${team
        ? ' assigneeId must be the exact ID of a project member. parentTaskId is optional and may only be the task that started the event. With it, people see the two tasks as linked. Without it, the new task is independent.' : ''}`,
      'tasks.update': 'Changes only the task that started the event. Omitted fields stay as they are. addTag keeps the existing tags. clearDue accepts only true and cannot be combined with dueAt.',
      ...(team && { 'tasks.linkedTask': 'Finds the task that a TaskCreated program linked to this one with parentTaskId. It is looked up with input.taskId and input.creationEventId. MISSING means there is no such task.' }),
    },
    values: {
      tags: 'Tags are saved in lowercase without surrounding spaces. Comparisons and results see the lowercase form.',
      status: 'For TaskCreated and TaskCompleted, CREATED means tasks.create ran, UPDATED means tasks.update ran, and NO_OP means neither ran.',
    },
    // The saved-model checks in both lifecycles enforce this.
    revision: `When currentContext.prior is present, a new proposal is accepted only with exactly the entrypoints of prior.programs: none added, none removed. ${
      team ? 'A Team project holds one customization, so another event cannot be added to it.' : 'Another event needs a new Personal customization, which the person can start.'}`,
    cases: {
      operations: `tasks.add works only when TaskBeforeCreate is the only program; it can also put an earlier task in place. With any other programs, only tasks.save and tasks.complete work.${
        team ? '' : ' TaskBeforeCreate cannot be combined with another event in one Personal proposal.'}`,
      start: `Each case starts with an empty project${team ? ' and its current members' : ''}. Tasks saved by earlier actions in the same case are present for later ones.`,
      programs: 'Only the programs in this proposal run. Without a TaskCreated program, saving a task has effect NONE; the same holds for completing.',
      times: 'Every task is added at 2026-01-02T03:04:05.678Z and completed at 2026-01-02T04:04:05.678Z. An exact relative due date follows from these. Times have this UTC form.',
      facts: `Facts describe the task after the rule has finished, so tasks.save and tasks.complete show any change the rule made to it.${
        team ? '' : ' For a task the rule created they show only its title; its other fields are an unverified limit.'}`,
      message: 'An empty text when the action succeeds. When a rule declines it, exactly the message that rule returns.',
      ...(team && {
        statusCode: '201 for a saved task, 200 for a completed task, 422 when a rule declines the action, 403 when that member may not complete the task. A declined save has status NOT_SAVED, an empty dueAt and the tags exactly as written in args; a declined completion leaves the task OPEN.',
        createdDetails: 'Describes only a task that the rule created during this action. If the rule created none, createdDetails has no fields and createdTitle is an empty text. If it created one, all five fields are present, with an empty text for no notes, due date or assignee. linked is true only when the program supplied parentTaskId.',
      }),
    },
  };
}
