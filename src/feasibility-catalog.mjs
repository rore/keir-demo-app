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
