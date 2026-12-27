import { loadHost, definitionFormats, digest, json } from '../../src/extension-catalog.mjs';
import { taskEffectVersions } from '../../src/task-effect-simulation.mjs';

// Test-authored choices and independent expectations, never a production evaluator/template.
export function taskTagNotesFixture({ projectId = 'project1', otherProjectId = 'project2' } = {}) {
  const host = loadHost('TaskBeforeCreate');
  const threshold = 3;
  const message = `Add notes for tasks with more than ${threshold} tags.`;
  const source = JSON.stringify({ language: definitionFormats(host.pins).source,
    domain: { id: host.pins.modelRef.domainId, version: host.pins.modelRef.domainVersion, fingerprint: host.pins.modelDigest },
    entrypoint: 'TaskBeforeCreate', name: 'notes-for-tagged-tasks',
    steps: [{ id: 'restricted', let: { cel: `size(input.tags) > ${threshold} && !input.hasNotes` } }],
    return: { record: { decision: { cel: 'restricted ? "DENY" : "ALLOW"' },
      message: { cel: 'restricted ? ' + JSON.stringify(message) + ' : ""' } } } }, null, 2);
  const tags = count => Array.from({ length: count }, (_, index) => 'tag' + index);
  // Expected decisions are chosen explicitly, not derived by evaluating the authored condition.
  const cases = [
    ['empty-without-notes', [], false, 'ALLOW'],
    ['three-without-notes', tags(3), false, 'ALLOW'],
    ['four-without-notes', tags(4), false, 'DENY'],
    ['four-with-notes', tags(4), true, 'ALLOW'],
    ['eight-without-notes', tags(8), false, 'DENY'],
    ['eight-with-notes', tags(8), true, 'ALLOW'],
    ['normalized-duplicates', ['client', 'review', 'internal'], false, 'ALLOW'],
    ['check-unavailable', tags(4), true, null],
  ].map(([id, values, hasNotes, decision]) => {
    const result = decision && { decision, message: decision === 'DENY' ? message : '' };
    const trace = decision ? [{ event: 'INVOCATION_START' }, { event: 'STEP_START', step: 'restricted' },
      { event: 'VALUE_BOUND', step: 'restricted' }, { event: 'RETURNED' }, { event: 'TERMINATED' }]
      : [{ event: 'INVOCATION_START' }, { event: 'TERMINATED', code: 'HOST_CONTEXT_INVALID' }];
    return JSON.stringify({ format: definitionFormats(host.pins).scenario, id,
      given: { input: { projectId, priority: 'normal', tags: values, hasNotes, hasDueDate: false }, fixture: decision ? 'normal' : 'invalid-key' },
      stubs: [], expect: { outcome: { classification: decision ? 'COMPLETED' : 'FAILED', effects: [],
        ...(decision ? { result } : { error: { code: 'HOST_CONTEXT_INVALID', path: '' } }),
        trace: trace.map((event, sequence) => ({ sequence, ...event })) }, calls: [],
      consumption: decision ? { status: decision === 'ALLOW' ? 'ALLOWED' : 'DENIED', result } : { status: 'BLOCKED' } } });
  });
  return { host, source, cases, metadata: { tagNotes: true, hookId: 'TaskBeforeCreate', projectId, otherProjectId, threshold, message, source, cases } };
}

// The retired checker counted every raw entry. Keep its exact report, source, and active pins.
export function seedHistoricalTagVariants(db, host, saved, evidenceId, original, changed) {
  const suite = saved.cases.map(text => text === original ? changed : text);
  const suiteBytes = json(suite), pins = { ...saved.pins, suiteDigest: digest(suiteBytes) }, identity = json(pins);
  const versions = taskEffectVersions(host);
  const suiteIdentity = digest(json({ ...versions, simulator: identity,
    cases: suite.map(text => ({ id: JSON.parse(text).id, digest: digest(text) })) }));
  const old = db.prepare('SELECT * FROM extension_evidence WHERE id=?').get(evidenceId);
  const payload = JSON.parse(old.payload), scenario = JSON.parse(changed);
  payload.identity = { dependencies: pins, ...versions, suiteDigest: suiteIdentity };
  payload.reports.find(item => item.id === scenario.id).report.scenario.proposal.tags = scenario.given.input.tags;
  db.prepare('UPDATE extension_revisions SET identity=? WHERE id=?').run(identity, saved.revisionId);
  db.prepare('UPDATE extension_authored SET suite=? WHERE revision_id=?').run(suiteBytes, saved.revisionId);
  db.prepare('UPDATE extension_evidence SET identity=?,suite_identity=?,payload=? WHERE id=?')
    .run(identity, suiteIdentity, json(payload), evidenceId);
  db.prepare('UPDATE extension_selections SET binding_pins=? WHERE revision_id=? AND owner_id=? AND hook_id=?')
    .run(json({ ...pins, approvedEvidenceId: evidenceId }), saved.revisionId, old.owner_id, host.pins.hook);
}
