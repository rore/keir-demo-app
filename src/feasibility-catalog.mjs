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
// they grant nothing, and the native services still decide every result.
export function daymarkCatalogNotes({ target }) {
  const team = target.startsWith('TEAM:');
  return {
    events: {
      TaskBeforeCreate: 'Runs when a task is about to be added. The input describes the proposed task, which is not saved yet. It checks tasks that a person adds and tasks that a rule creates. DENY stops the save: a person sees the returned message, and a rule\'s create fails. With ALLOW, return an empty message.',
      TaskCreated: 'Runs once after a person adds a task. input.taskId is that task and input.occurredAt is when it was added. A task created by a rule does not start this event.',
      TaskCompleted: `Runs once after a person completes a task. input.taskId is that task and input.occurredAt is when it was completed.${team ? ' Completing a task that a rule created does not start it.' : ''}`,
      ...(team && { TaskBeforeComplete: 'Runs when a task is about to be completed. DENY keeps it open and shows the person the returned message. With ALLOW, return an empty message. Completing a task that a rule created does not start it.' }),
      timing: 'No published event runs at a later time or on a schedule.',
    },
    capabilities: {
      'tasks.get': 'Reads a task as it is now. Use input.taskId for the task that started the event. Its projectId is the project to use for other operations. dueAt is absent when there is no due date.',
      'tasks.openMatch': 'matches is true when the project has at least one open task with exactly this title, including letter case. Completed tasks do not count. Use the project of the task that started the event. After a task is added, that task is open and counts too.',
      'tasks.create': `Creates one open task in the project. Omitted fields use the defaults: empty notes, no tags, normal priority, no due date${team ? ', no assignee and no parent' : ''}. tagsText is a comma-separated list.${team
        ? ' assigneeId must be the exact ID of a project member. parentTaskId links the new task and may only be the task that started the event. Leave it out unless the person asks for a linked task or a dependency.' : ''}`,
      'tasks.update': 'Changes only the task that started the event. Omitted fields stay as they are. addTag keeps the existing tags. clearDue accepts only true and cannot be combined with dueAt.',
      ...(team && { 'tasks.linkedTask': 'Finds the task that a TaskCreated program linked to this one with parentTaskId. Use input.taskId and input.creationEventId. MISSING means there is no such task.' }),
    },
    values: {
      tags: 'Tags are saved in lowercase without surrounding spaces. Compare and expect lowercase tags.',
      status: 'For TaskCreated and TaskCompleted, return CREATED after tasks.create, UPDATED after tasks.update, and NO_OP when neither ran.',
    },
    // The saved-model checks in both lifecycles enforce this.
    revision: `When currentContext.prior is present, a new proposal must keep exactly the entrypoints of prior.programs: none added, none removed. If the request needs a different event, say that this saved ${
      team ? "Team customization cannot take it, and that a Team project holds one customization" : 'customization cannot take it, and that the person can start a new Personal customization for it'}. Do not prepare it.`,
    cases: {
      operations: `Use only tasks.add when TaskBeforeCreate is the only program, also to put an earlier task in place. Otherwise use only tasks.save and tasks.complete.${
        team ? '' : ' TaskBeforeCreate cannot be combined with another event in one Personal proposal.'}`,
      start: `Each case starts with an empty project${team ? ' and its current members' : ''}. To have another task present, save it with an earlier action in the same case.`,
      programs: 'Only the programs in this proposal run. Without a TaskCreated program, saving a task has effect NONE; the same holds for completing.',
      times: 'Every task is added at 2026-01-02T03:04:05.678Z and completed at 2026-01-02T04:04:05.678Z. Use these to work out an exact relative due date. Write times in this UTC form.',
      facts: `Facts describe the task after the rule has finished, so tasks.save and tasks.complete show any change the rule made to it.${
        team ? '' : ' For a task the rule created they show only its title; its other fields are an unverified limit.'}`,
      message: 'An empty text when the action succeeds. When a rule declines it, exactly the message that rule returns.',
      ...(team && {
        statusCode: '201 for a saved task, 200 for a completed task, 422 when a rule declines the action, 403 when that member may not complete the task. A declined save has status NOT_SAVED, an empty dueAt and the tags exactly as written in args; a declined completion leaves the task OPEN.',
        createdDetails: 'Describes only a task that the rule created during this action. If the rule created none, leave out every field of createdDetails and set createdTitle to an empty text. If it created one, give all five fields, with an empty text for no notes, due date or assignee. linked is true only when the program supplied parentTaskId.',
      }),
    },
  };
}
