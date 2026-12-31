import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { taskEffectService } from '../../src/data.mjs';
import { digest, json, definitionForPins, TASK_HOOK, TASK_DEFINITION } from '../../src/extension-catalog.mjs';
import { taskEffectSyntax, taskEffectScenarioExamples, taskEffectVersions } from '../../src/task-effect-simulation.mjs';
import { taskImpactTables } from '../../src/task-impact-schema.mjs';

// Retain the original Keir 2 source, artifact and proof when qualifying the new runtime.
const artifact = readFileSync(new URL('./current-task-workflow-artifact.json', import.meta.url));
const reports = JSON.parse(readFileSync(new URL('./current-task-workflow-reports.json', import.meta.url), 'utf8'));
const original = JSON.parse(artifact), priorPackage = JSON.parse(readFileSync(new URL('../../vendor/keir-0.2.0-provenance.json', import.meta.url)));

// Reconstruct historical test databases only. Schema 28 is not downgradable.
export function removeTaskImpactSchema(db) {
  db.exec(`DROP TRIGGER task_impact_version_on_insert; DROP TRIGGER task_impact_version_on_update;
    ${taskImpactTables.map(table => `DROP TABLE ${table};`).join('\n')}`);
}

export function restoreEventSelectionSchema(db) {
  removeTaskImpactSchema(db);
  db.exec('DROP TABLE personal_review_selections');
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name='extension_selections'").get();
  db.exec(`ALTER TABLE extension_selections RENAME TO current_selections;
    ${sql.replace(",'PersonalReview'", '')};
    INSERT INTO extension_selections(rowid,owner_id,hook_id,revision_id,generation,binding_pins)
      SELECT rowid,owner_id,hook_id,revision_id,generation,binding_pins FROM current_selections;
    DROP TABLE current_selections;`);
}

export function seedTaskEffectBinding(db, owner = 'maya') {
  const extensionId = randomUUID(), revisionId = randomUUID(), evidenceId = randomUUID();
  const host = definitionForPins({ modelDigest: original.modelRef.digest, modelRef: original.modelRef, definitionId: TASK_DEFINITION,
    compiler: original.compiler, environment: original.environment, packageIntegrity: priorPackage.integrity,
    hook: TASK_HOOK, consumer: { id: 'demo.task.completion', kind: 'EVENT_REPORT', version: '1' }, adapter: 'native-task-effect/2' });
  const versions = taskEffectVersions(host), source = Buffer.from(taskEffectSyntax(host));
  const scenarios = taskEffectScenarioExamples(host), suite = json(scenarios), compiledSourceDigest = JSON.parse(artifact).sourceDigest;
  const identity = { ...host.pins, artifactDigest: digest(artifact), rawSourceDigest: digest(source), compiledSourceDigest,
    suiteDigest: digest(suite), fixture: versions.fixtureVersion };
  db.prepare('INSERT INTO extensions(id,owner_id,hook_id,name,created_at,draft_version) VALUES (?,?,?,?,?,0)')
    .run(extensionId, owner, 'TaskCompleted', 'Native storage fixture', Date.now());
  db.prepare('INSERT INTO extension_revisions VALUES (?,?,?,?,?)').run(revisionId, owner, 'authored', json(identity), 'customer');
  db.prepare('INSERT INTO extension_revision_links VALUES (?,?,?)').run(revisionId, owner, extensionId);
  db.prepare('UPDATE extensions SET draft_revision_id=? WHERE id=?').run(revisionId, extensionId);
  db.prepare('INSERT INTO extension_authored VALUES (?,?,?,?,?,?)').run(revisionId, owner, 'Native storage fixture', source, artifact, suite);
  const suiteIdentity = digest(json({ ...versions, simulator: json(identity), cases: scenarios.map(text => ({ id: JSON.parse(text).id, digest: digest(text) })) }));
  const payload = json({ identity: { dependencies: identity, ...versions, suiteDigest: suiteIdentity }, reports });
  db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,1)').run(evidenceId, owner, revisionId, json(identity), suiteIdentity, payload);
  db.prepare('INSERT INTO extension_approvals VALUES (?,?,?)').run(owner, revisionId, evidenceId);
  return { revisionId, extensionId, pins: { ...identity, approvedEvidenceId: evidenceId } };
}
export function invocationFor(effects, owner, eventId, requestKey = effects.keyFor(owner, eventId)) {
  const event = effects.status(owner, eventId);
  return { requestKey, event: { id: eventId, source: event.sourceTaskId }, deadline: { clock: { nowMs: () => 0 }, expiresAtMs: 1000 } };
}

// Storage fixtures supply a fresh direct context; the production service has no authority callbacks.
export function nativeEffectService(db) {
  const service = taskEffectService(db);
  return { ...service,
    claim(owner, eventId, context = invocationFor(service, owner, eventId)) { return service.claim(owner, eventId, context); },
    createTaskOnce(owner, key, input, context) {
      const event = db.prepare('SELECT event_id FROM task_events WHERE owner_id=? AND original_key=?').get(owner, key?.value);
      return service.createTaskOnce(owner, key, input, context ?? (event && invocationFor(service, owner, event.event_id, key)));
    },
  };
}
