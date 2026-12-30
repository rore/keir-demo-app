import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { AppError, notFound, transaction } from './data.mjs';
import { projectAccess } from './team-native.mjs';
import { teamModel, teamModelBytes, validateTeamBundle } from './team-runtime.mjs';
import { createCompiler } from './compiler.mjs';
import { checkReceipt } from '@keir/authoring/verification';
import { BEFORE_CREATE, digest, json } from './extension-catalog.mjs';
import { normalizeTeamCases, simulateTeam, TEAM_HARNESS } from './team-simulation.mjs';
import { normalizeTeamAgreement, qualifyAuthoredTeam, teamAgreementUsers, TEAM_BINDINGS, TEAM_QUALIFICATION } from './team-qualification.mjs';
import { scopedCompletionManifest, readCompletionManifest, completionOffer, completionCases, completionHarness, completionProofMatches, SHARED_MANIFEST, sharedHook, sharedHost } from './shared-completion-contract.mjs';
import { BUNDLE_MANIFEST, isTaskBundle, presentHooks, cachedBundleProof, cachedTaskBundle, checkTaskBundle, compileTaskBundle } from './shared-task-bundle.mjs';
import { checkSharedCompletion } from './shared-completion.mjs';
import { orderedTeamCheck } from './shared-task-bundle.mjs';
import { TEAM_CORE_BUSINESS_CHECK, issueTeamCoreBusiness } from './team-business-proof.mjs';
import { PREPARED_MINI_APP, PreparationError, validateScopedOperations } from './mini-app-preparation.mjs';
import { daymarkPublishedDefinition, daymarkTeamMembers } from './feasibility-catalog.mjs';
import { daymarkSemantics, requireCompatibleSemantics } from './host-semantics.mjs';
import { readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { linkWitness } from '@keir/authoring/verification';
import { checkMiniApp, completeNativeExamples, observePreparedCase, readTeamMiniApp, TEAM_ACTION_BYTES, miniAppEligible, miniAppReportMatches,
   teamEventIsolation, teamNestedIsolation, teamNestedProofVersion, usesSaveThenClearDue, validateTeamMiniAppPlan, validateTeamMiniAppSize } from './mini-app-native-check.mjs';

const hooks = ['TaskCreated', 'TaskBeforeComplete'];
const template = readFileSync(new URL('../keir/team-review-v1.json', import.meta.url), 'utf8');
const examples = readFileSync(new URL('../keir/team-review-examples-v1.json', import.meta.url), 'utf8');
const load = name => JSON.parse(readFileSync(new URL('../vendor/' + name, import.meta.url), 'utf8'));
const conflict = () => new AppError(409, 'The Team draft or access changed. Read saved state before trying again.');
const bounded = (value, limit, label) => {
  const text = json(value);
  if (typeof text !== 'string' || Buffer.byteLength(text) > limit) throw new AppError(413, `${label} exceeds the size limit.`);
  return text;
};
const fields = (input, names) => {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== names.length
      || names.some(key => !Object.hasOwn(input, key))) throw new AppError(400, 'Use only the supported Team fields.');
};
const version = n => { if (!Number.isSafeInteger(n) || n < 0 || n >= Number.MAX_SAFE_INTEGER) throw conflict(); };
const id = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(value)) throw notFound(); return value; };
const operationId = value => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))
    throw new AppError(400, 'Use the original action operation ID.');
  return value;
};

export function createTeamCapability(db, { compiler = createCompiler({ modelBytes: teamModelBytes, javaExecutable: process.env.KEIR_JAVA_BIN }),
  sharedCompiler = compiler, miniAppHost, semantics = daymarkSemantics } = {},
  { simulate = simulateTeam, now = () => Math.floor(performance.now()) } = {}) {
  const operations = new Set(), simulations = new Set();
  let closed = false, simulationCount = 0;
  function access(actor, projectId, authorize) {
    if (authorize && authorize() !== actor) throw new AppError(401, 'Your demo session changed. Sign in again.');
    const project = projectAccess(db, actor, id(projectId));
    if (project.mode !== 'TEAM') throw notFound();
    if (project.role !== 'ADMIN') throw new AppError(403, 'Only a current project admin can read or prepare a capability.');
    return project;
  }
  const draft = projectId => {
    const row = db.prepare('SELECT * FROM team_drafts WHERE project_id=?').get(projectId);
    if (!row) throw conflict();
    return row;
  };
  function revision(projectId, revisionId) {
    const row = db.prepare('SELECT * FROM team_revisions WHERE project_id=? AND revision_id=?').get(projectId, id(revisionId));
    if (!row || row.source_bundle === null) throw notFound();
    return row;
  }
  function reviewer(projectId, parameters) {
    if (parameters.kind === 'authored-team/1') {
      for (const userId of teamAgreementUsers(parameters.agreement))
        if (!db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?').get(projectId, userId)) throw conflict();
      for (const c of parameters.agreement.examples) for (const actor of c.actors)
        if (db.prepare('SELECT role FROM project_members WHERE project_id=? AND user_id=?').get(projectId, actor.userId)?.role !== actor.role) throw conflict();
      return;
    }
    if (!db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?').get(projectId, parameters.reviewerId)) throw conflict();
  }
  function current(projectId, expected, revisionId, allowRevoked = false) {
    const d = draft(projectId);
    if (d.draft_version !== expected || revisionId !== undefined && d.revision_id !== revisionId) throw conflict();
    if (d.revision_id && !allowRevoked && db.prepare('SELECT revoked_at FROM team_revisions WHERE project_id=? AND revision_id=?').get(projectId, d.revision_id)?.revoked_at !== null) throw conflict();
    return d;
  }
  // Guards approving and turning on. A version already in use keeps running.
  const currentSemantics = (actor, projectId, authorize, source) => {
    const scope = { actor, target: `TEAM:${projectId}`, authorize: () => access(actor, projectId, authorize) };
    requireCompatibleSemantics(source, source.parameters?.hostId ? miniAppHost?.semantics?.(scope) : semantics(scope));
  };
  function currentMiniAppAuthority(actor, projectId, authorize, source) {
    const hostId = source.parameters?.hostId, target = `TEAM:${projectId}`;
    if (!hostId) {
      if (source.membersDigest && source.membersDigest !== digest(json(daymarkTeamMembers(db, projectId)))) throw conflict();
      return;
    }
    if (hostId !== miniAppHost?.id) throw conflict();
    const scope = { actor, target, authorize: () => access(actor, projectId, authorize) };
    scope.authorize();
    const isolation = miniAppHost.isolation(scope);
    if (!isolation || source.isolationDigest !== digest(json(isolation))) throw conflict();
    const { entries } = JSON.parse(readAuthoringCatalog(miniAppHost, scope));
    if (!source.programs.every(({ model, entrypoint }) => resolvePublishedDefinition(miniAppHost, scope, entries, model, entrypoint)))
      throw conflict();
    return { isolation, entries };
  }
  const summary = row => {
    if (!row) return null;
    const parameters = row.source_bundle ? JSON.parse(row.source_bundle).parameters : null;
    return { revisionId: row.revision_id, manifest: JSON.parse(row.manifest), revoked: row.revoked_at !== null, parameters,
      ...(parameters?.kind === 'authored-team/1' ? { agreement: parameters.agreement } : {}) };
  };
  const authored = row => JSON.parse(row.source_bundle).parameters.kind === 'authored-team/1';
  const shared = row => Object.hasOwn(JSON.parse(row.manifest), 'format');
  const latestEvidence = (projectId, revisionId) => db.prepare('SELECT * FROM team_evidence WHERE project_id=? AND revision_id=? ORDER BY rowid DESC LIMIT 1').get(projectId, revisionId);
  const receipt = (row, includeInput = true) => ({
    kind: row.kind, id: row.id, operationId: row.operation_id, actorId: row.actor_id, createdAt: row.created_at,
    revisionId: row.revision_id,
    ...(['deactivations', 'revocations'].includes(row.kind) ? { result: JSON.parse(row.result) }
      : { evidenceId: JSON.parse(row.input).evidenceId, approvalId: row.kind === 'approvals' ? row.id : row.approval_id }),
    ...(row.kind === 'activations' ? { generation: row.generation } : {}),
    ...(includeInput ? { input: JSON.parse(row.input) } : {}),
  });
  function savedOperation(actor, projectId, op) {
    const rows = ['approvals', 'activations'].map(kind => db.prepare(`SELECT *,? AS kind FROM team_${kind}
      WHERE project_id=? AND actor_id=? AND operation_id=?`).get(kind, projectId, actor, op)).filter(Boolean);
    const control = db.prepare('SELECT * FROM team_controls WHERE project_id=? AND actor_id=? AND operation_id=?').get(projectId, actor, op);
    if (control) rows.push(control);
    if (rows.length > 1) throw new AppError(503, 'The saved action cannot be identified safely.');
    return rows[0] ?? null;
  }
  function selectionView(projectId) {
    const selected = db.prepare('SELECT * FROM team_selections WHERE project_id=?').get(projectId);
    const activation = selected && db.prepare(`SELECT *,'activations' AS kind FROM team_activations
      WHERE project_id=? AND generation=? AND revision_id=?`).get(projectId, selected.generation, selected.revision_id);
    return { available: !!selected, generation: selected?.generation ?? null, revisionId: selected?.revision_id ?? null,
      activation: activation ? receipt(activation, false) : null };
  }
  function controlTarget(projectId, revisionId) {
    const row = db.prepare('SELECT revision_id,revoked_at FROM team_revisions WHERE project_id=? AND revision_id=?').get(projectId, id(revisionId));
    if (!row) throw notFound();
    return { revisionId: row.revision_id, revokedAt: row.revoked_at };
  }
  function namedStopTarget(projectId, target) {
    const row = db.prepare(`SELECT substr(coalesce(json_extract(source_bundle,'$.agreement.summary'),
      json_extract(source_bundle,'$.agreement.outcomes[0]'),json_extract(source_bundle,'$.parameters.title')),1,160) AS label
      FROM team_revisions WHERE project_id=? AND revision_id=?`).get(projectId, target.revisionId);
    return { ...target, label: row?.label ?? null };
  }
  // The activation that this version's own Turn off ended, while nothing else has changed the project's selection since.
  function stoppedActivation(projectId, revisionId, selected = selectionView(projectId)) {
    if (!selected.available || selected.revisionId !== null) return null;
    const stop = db.prepare(`SELECT result FROM team_controls WHERE project_id=? AND revision_id=? AND kind='deactivations'
      ORDER BY rowid DESC LIMIT 1`).get(projectId, revisionId);
    const { before, after } = stop ? JSON.parse(stop.result) : {};
    return before?.revisionId === revisionId && before.activation?.revisionId === revisionId
      && after.revisionId === null && after.generation === selected.generation ? before.activation : null;
  }
  // This version, or another saved copy of exactly the same rule, was permanently stopped.
  const sourceRevoked = (projectId, revisionId) => !!db.prepare(`SELECT 1 FROM team_revisions r JOIN team_revisions same
    ON same.project_id=r.project_id AND same.artifacts=r.artifacts AND same.revoked_at IS NOT NULL
    WHERE r.project_id=? AND r.revision_id=? LIMIT 1`).get(projectId, revisionId);
  const wasActivated = (projectId, revisionId) => !!db.prepare('SELECT 1 FROM team_activations WHERE project_id=? AND revision_id=? LIMIT 1').get(projectId, revisionId);
  const preparedReads = new Map();
  function executable(projectId, row) {
    const manifest = JSON.parse(row.manifest);
    if (manifest.format === PREPARED_MINI_APP) {
      // Authority and proof are checked by the caller; only immutable admission is cached.
      const identity = digest(json([projectId, row.revision_id, row.manifest, row.source_bundle, row.artifacts]));
      if (!manifest.hostId && preparedReads.has(identity)) return preparedReads.get(identity);
      const source = JSON.parse(row.source_bundle), artifacts = JSON.parse(row.artifacts);
      const result = { source, manifest, miniApp: readTeamMiniApp(projectId, source, artifacts, manifest, miniAppHost) };
      if (!manifest.hostId) {
        if (preparedReads.size === 8) preparedReads.delete(preparedReads.keys().next().value);
        preparedReads.set(identity, result);
      }
      return result;
    }
    const source = JSON.parse(row.source_bundle), artifacts = JSON.parse(row.artifacts);
    if (isTaskBundle(manifest.format)) {
      const present = presentHooks(manifest);
      if (source.parameters?.kind !== manifest.format || Object.keys(artifacts).length !== present.length) throw conflict();
      const bytes = Object.fromEntries(present.map(hook => [hook, Buffer.from(artifacts[manifest.hooks[hook].artifactDigest])]));
      return { source, manifest, bundle: readTaskBundle('TEAM', projectId, source.sources, bytes, source.cases, manifest, source.orderedSequence) };
    }
    if (Object.hasOwn(manifest, 'format')) {
      if (manifest.format !== SHARED_MANIFEST || source.parameters?.kind !== SHARED_MANIFEST
          || Object.keys(artifacts).length !== 1 || typeof artifacts[manifest.hooks?.[sharedHook(manifest)]?.artifactDigest] !== 'string') throw conflict();
      const binding = readCompletionManifest('TEAM', projectId, manifest, source.source,
         Buffer.from(artifacts[manifest.hooks[sharedHook(manifest)].artifactDigest]), source.cases);
      return { source, manifest, binding };
    }
    const compilerPins = load('compiler-provenance.json'), runtimePins = load('provenance.json');
    const runtime = { package: runtimePins.package, version: runtimePins.version, sha256: runtimePins.sha256, integrity: runtimePins.integrity };
    if (!['scripted-review/1', 'authored-team/1'].includes(source.parameters?.kind) || json(source.runtime) !== json(runtime)
        || source.compiler?.compiler !== compilerPins.compiler || source.compiler?.artifact?.sha256 !== compilerPins.artifact.sha256
        || json(source.compiler?.environment) !== json(compilerPins.environment)) throw conflict();
    if (source.parameters.kind === 'authored-team/1') {
      fields(source.sources, hooks); fields(source.hooks, hooks);
      if (source.parameters.qualificationPolicy !== TEAM_QUALIFICATION) throw conflict();
    }
    const bytes = Object.fromEntries(hooks.map(hook => {
      const text = artifacts[manifest[hook]], sourceText = source.sources?.[hook], pins = source.hooks?.[hook];
      if (source.parameters.kind === 'authored-team/1' && manifest[hook] === null) {
        if (sourceText !== null || json(pins) !== json({ present: false, rawSourceDigest: null, sourceDigest: null, artifactDigest: null, modelRef: null })
            || source.parameters.agreement.claims.some(c => c.hook === hook)) throw conflict();
        return [hook, null];
      }
      if (source.parameters.kind === 'authored-team/1' && !source.parameters.agreement.claims.some(c => c.hook === hook)) throw conflict();
      if (typeof text !== 'string' || typeof sourceText !== 'string' || Buffer.byteLength(sourceText) > 65536
          || !pins?.present || digest(text) !== manifest[hook] || pins.artifactDigest !== manifest[hook]
          || digest(sourceText) !== pins.rawSourceDigest) throw conflict();
      const artifact = JSON.parse(text);
      if (artifact.sourceDigest !== pins.sourceDigest || artifact.sourceDigest !== digest(sourceText)
          || artifact.compiler !== compilerPins.compiler || json(artifact.environment) !== json(compilerPins.environment)
          || json(artifact.modelRef) !== json(pins.modelRef) || artifact.modelRef?.digest !== digest(json(teamModel))) throw conflict();
      return [hook, Buffer.from(text)];
    }));
    const valid = validateTeamBundle(bytes);
    if (json(valid.artifacts) !== json(artifacts) || hooks.some(hook => valid.manifest[hook] !== manifest[hook])
        || manifest.modelDigest !== valid.manifest.modelDigest || json(manifest.grants) !== json(valid.manifest.grants)
        || manifest.executableIdentity !== digest(json({ projectId, modelDigest: manifest.modelDigest, grants: manifest.grants, sourceBundle: source }))) throw conflict();
    if (source.parameters.kind === 'authored-team/1'
        && json(normalizeTeamAgreement(source.parameters.agreement)) !== json(source.parameters.agreement)) throw conflict();
    return { source, manifest };
  }
  const readTaskBundle = cachedTaskBundle(), verifiedBundleProof = cachedBundleProof();
  function priorPrograms(projectId, row, hostId) {
    const format = JSON.parse(row.manifest).format;
    if (format !== PREPARED_MINI_APP && (hostId || format !== SHARED_MANIFEST && !isTaskBundle(format))) return null;
    const exact = executable(projectId, row);
    if (exact.miniApp) return exact.manifest.hostId === hostId ? exact.source.programs : null;
    const parts = exact.bundle?.bindings ?? { [exact.binding.hook]: exact.binding };
    const programs = Object.entries(parts).map(([entrypoint, binding]) => ({
      entrypoint, model: binding.host.pins.modelRef.digest,
      source: exact.bundle ? exact.source.sources[entrypoint] : exact.source.source,
    }));
    return programs.every(({ entrypoint, model }) => daymarkPublishedDefinition(`TEAM:${projectId}`, model, entrypoint)) ? programs : null;
  }
  function requirePriorModels(projectId, revisionId, programs, hostId) {
    if (!revisionId) return;
    const prior = priorPrograms(projectId, revision(projectId, revisionId), hostId);
    const pins = new Map(programs.map(({ entrypoint, model }) => [entrypoint, model]));
    if (!prior || pins.size !== prior.length || prior.some(({ entrypoint, model }) => pins.get(entrypoint) !== model))
      throw new PreparationError('BASE_MODEL_UNSUPPORTED', '/programs');
  }
  function validatePreparedPlan(actor, projectId, programs, cases, base) {
    access(actor, projectId);
    validateTeamMiniAppPlan(programs, cases, base, daymarkTeamMembers(db, projectId));
    // A fresh start does not revise the stopped draft, so it may use other task events. A rule in use still limits it.
    if (!(base.fresh === true && base.selectionRevisionId === null)) requirePriorModels(projectId, base.revisionId, programs);
    if (base.selectionRevisionId !== base.revisionId) requirePriorModels(projectId, base.selectionRevisionId, programs);
  }
  function requireCompleteExamples(source, manifest) {
    if (!completeNativeExamples(source, manifest)) throw Object.assign(
      new AppError(409, 'The task examples do not verify the full rule. Revise the rule before approving or turning it on.'),
      { code: 'TEAM_UNVERIFIED' });
  }
  function qualify(projectId, row, proof, submitted, exact, isolation) {
    if (!proof || proof.revision_id !== row.revision_id || proof.project_id !== projectId || row.revoked_at !== null) throw conflict();
    const { source, manifest, binding, bundle, miniApp } = exact ?? executable(projectId, row);
    if (miniApp) {
      if (proof.passed !== 1 || proof.harness !== PREPARED_MINI_APP || proof.executable_identity !== miniApp.executableIdentity
          || proof.case_digest !== manifest.caseDigest || proof.cases !== json(source.cases)
           || submitted && json(submitted) !== proof.cases || !miniAppEligible(miniApp, JSON.parse(proof.report), isolation)) throw conflict();
      return proof;
    }
    if (bundle) {
      if (proof.passed !== 1 || proof.harness !== manifest.harness || proof.executable_identity !== bundle.executableIdentity
          || proof.case_digest !== manifest.caseDigest || proof.cases !== json(source.cases)
          || submitted && json(submitted) !== proof.cases || !verifiedBundleProof(bundle, row.revision_id, proof.report)) throw conflict();
      return proof;
    }
    if (binding) {
      if (proof.passed !== 1 || proof.harness !== binding.harness || proof.executable_identity !== binding.executableIdentity
          || proof.case_digest !== manifest.caseDigest || proof.cases !== json(binding.cases)
          || submitted && json(submitted) !== proof.cases || !completionProofMatches(binding, row.revision_id, JSON.parse(proof.report))) throw conflict();
      return proof;
    }
    reviewer(projectId, source.parameters);
    const isAuthored = source.parameters.kind === 'authored-team/1';
    const cases = normalizeTeamCases(JSON.parse(proof.cases), { authored: isAuthored }), contract = normalizeTeamCases(JSON.parse(examples));
    const report = JSON.parse(proof.report);
    if (proof.passed !== 1 || proof.harness !== TEAM_HARNESS || report.harness !== TEAM_HARNESS || report.passed !== true
        || proof.executable_identity !== manifest.executableIdentity || proof.case_digest !== digest(json(cases))
        || submitted && json(submitted) !== json(cases) || !isAuthored && cases.length !== contract.length
        || !Array.isArray(report.cases) || report.cases.length !== cases.length) throw conflict();
    if (isAuthored) {
      const qualification = qualifyAuthoredTeam({ agreement: source.parameters.agreement, cases, report, manifest,
        artifacts: JSON.parse(row.artifacts), projectId });
      if (!qualification.eligible || json(report.qualification) !== json(qualification)) {
        const error = new AppError(409, qualification.unverified.join(' ') || 'The saved qualification does not match this exact revision.');
        error.code = 'TEAM_UNVERIFIED'; throw error;
      }
      return proof;
    }
    for (const [i, c] of cases.entries()) {
      const required = contract[i], result = report.cases[i];
      const structure = c => ({ actors: c.actors, fault: c.fault, initialTasks: c.initialTasks,
        actions: c.actions.map(({ expect, ...action }) => action) });
      if (json(structure(c)) !== json(structure(required)) || result.id !== c.id || result.name !== c.name
          || result.passed !== true || !Array.isArray(result.events) || result.events.length !== c.actions.length) throw conflict();
      for (const [j, action] of c.actions.entries()) {
        const event = result.events[j];
        if (event.action !== action.op || event.ref !== action.ref || json(event.expected) !== json(action.expect)
            || !Array.isArray(event.mismatches) || event.mismatches.length || !event.observed
            || !event.native?.taskId || !Number.isInteger(event.native.writeAttempts) || event.native.writeAttempts < 0 || event.native.writeAttempts > 1
            || Object.entries(required.actions[j].expect).some(([key, value]) => action.expect[key] !== value)
            || Object.entries(action.expect).some(([key, value]) => event.observed[key] !== value)) throw conflict();
        if (action.op === 'dispatch' && (event.runtime?.hook !== 'TaskCreated'
            || event.runtime.outcome?.classification !== event.observed.outcome)) throw conflict();
        if (event.observed.receipt === 'CONFIRMED') {
          const r = event.native.receipt;
          if (r?.effect !== 'CONFIRMED' || r.eventId !== event.native.eventId || r.result?.effect !== 'CONFIRMED'
              || typeof r.result.value?.id !== 'string' || JSON.parse(r.payload).parentTaskId !== event.native.taskId
              || JSON.parse(r.payload).projectId !== projectId) throw conflict();
        }
      }
    }
    return proof;
  }
  function qualifiedSharedSelection(projectId, revisionId, activationId, manifest, authorityFor) {
    const row = revision(projectId, revisionId);
    if (row.manifest !== manifest || row.revoked_at !== null) throw conflict();
    const activated = db.prepare(`SELECT p.evidence_id FROM team_activations a JOIN team_approvals p
      ON a.approval_id=p.id AND a.project_id=p.project_id AND a.revision_id=p.revision_id
      WHERE a.id=? AND a.project_id=? AND a.revision_id=?`).get(activationId, projectId, revisionId);
    const proof = activated && db.prepare('SELECT * FROM team_evidence WHERE id=?').get(activated.evidence_id);
    const exact = executable(projectId, row);
    qualify(projectId, row, proof, undefined, exact, authorityFor?.(exact.source)?.isolation);
    return { ...exact, approvalEvidenceId: proof.id };
  }
  function state(actor, projectId, authorize) {
    const project = access(actor, projectId, authorize), d = draft(projectId);
    const rev = d.revision_id ? revision(projectId, d.revision_id) : null;
    const selected = db.prepare(`SELECT r.* FROM team_selections s LEFT JOIN team_revisions r
      ON r.project_id=s.project_id AND r.revision_id=s.revision_id WHERE s.project_id=?`).get(projectId);
    const evidence = rev ? db.prepare(`SELECT id,revision_id AS revisionId,executable_identity AS executableIdentity,
      case_digest AS caseDigest,passed,created_at AS createdAt FROM team_evidence WHERE project_id=? AND revision_id=?
      ORDER BY rowid DESC LIMIT 1`).get(projectId, rev.revision_id) ?? null : null;
    const approval = rev && evidence && db.prepare(`SELECT *,'approvals' AS kind FROM team_approvals
      WHERE project_id=? AND revision_id=? AND evidence_id=? ORDER BY rowid DESC LIMIT 1`).get(projectId, rev.revision_id, evidence.id);
    let eligibility = { eligible: false, reason: 'Prepare and check this draft before approving it.' };
    if (rev) {
      try {
        let authority;
         const manifest = JSON.parse(rev.manifest);
         if (manifest.format === PREPARED_MINI_APP) {
           const source = JSON.parse(rev.source_bundle);
           requireCompleteExamples(source, manifest);
          authority = currentMiniAppAuthority(actor, projectId, authorize, source);
          currentSemantics(actor, projectId, authorize, source);
        }
         qualify(projectId, rev, latestEvidence(projectId, rev.revision_id), undefined, undefined, authority?.isolation);
        eligibility = { eligible: true, reason: '' };
      }
      catch (error) { eligibility = { eligible: false, ...(error.code === 'SEMANTICS_CHANGED' && { semanticsChanged: true }), reason: ['TEAM_UNVERIFIED', 'SEMANTICS_CHANGED'].includes(error.code) ? error.message
        : shared(rev) || authored(rev) ? 'This draft needs current matching native evidence, complete agreed coverage and current project access.'
          : 'This draft needs the complete current six-example check and current reviewer access.' }; }
    }
    access(actor, projectId, authorize);
    return { project: { id: project.id, name: project.name, role: project.role }, draftVersion: d.draft_version,
      draft: summary(rev), selected: selected?.revision_id ? summary(selected) : null, evidence,
       examples: rev && shared(rev) ? JSON.parse(rev.source_bundle).cases : rev && authored(rev) ? JSON.parse(rev.source_bundle).parameters.agreement.examples : JSON.parse(examples),
      eligibility, approval: approval ? receipt(approval, false) : null, selection: selectionView(projectId) };
  }
  async function operation(ms, signal, action) {
    if (closed) throw conflict();
    const controller = new AbortController(), expires = now() + ms;
    let last = now();
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    const lease = { signal: combined, now, remaining: () => expires - now(), check() {
      const time = now();
      if (closed || combined.aborted || !Number.isSafeInteger(time) || time < last || time >= expires) throw conflict();
      last = time;
    } };
    const timer = setTimeout(() => controller.abort(), ms);
    const entry = { controller, done: null };
    operations.add(entry);
    try {
      entry.done = Promise.resolve().then(() => { lease.check(); return action(lease); });
      return await entry.done;
    } finally { clearTimeout(timer); operations.delete(entry); }
  }
  function parameters(input) {
    fields(input, ['expectedDraftVersion', 'reviewerId', 'title', 'intent']);
    version(input.expectedDraftVersion);
    if (typeof input.reviewerId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(input.reviewerId)
        || typeof input.title !== 'string' || !input.title.isWellFormed() || !input.title.trim()
        || input.title.length > 120 || /\p{Cc}/u.test(input.title)
        || typeof input.intent !== 'string' || !input.intent.isWellFormed() || Buffer.byteLength(input.intent) > 4096 || /\p{Cc}/u.test(input.intent.replace(/[\n\r\t]/g, '')))
      throw new AppError(400, 'Choose one reviewer, a title of 1–120 characters and up to 4 KiB of recorded intent.');
    bounded(input, 16384, 'Proposal');
    return { kind: 'scripted-review/1', reviewerId: input.reviewerId, title: input.title.trim(), intent: input.intent };
  }
  function choose(kind, actor, projectId, input, authorize, { signal, inTransaction = false } = {}) {
    access(actor, projectId, authorize);
    id(input?.revisionId);
    const chosen = revision(projectId, input.revisionId), isShared = shared(chosen), manifest = JSON.parse(chosen.manifest);
    const prepared = manifest.format === PREPARED_MINI_APP;
    fields(input, ['operationId', 'expectedDraftVersion', 'revisionId', 'evidenceId', 'cases',
      ...(kind === 'activations' ? ['approvalId'] : []),
      ...(kind === 'activations' || prepared ? ['expectedSelectionGeneration'] : []),
      ...(prepared ? ['expectedSelectionRevisionId'] : [])]);
    operationId(input.operationId); version(input.expectedDraftVersion); id(input.evidenceId);
    if (kind === 'activations') { id(input.approvalId); version(input.expectedSelectionGeneration); }
    if (prepared) {
      version(input.expectedSelectionGeneration);
      if (input.expectedSelectionRevisionId !== null) id(input.expectedSelectionRevisionId);
    }
    const isBundle = isTaskBundle(manifest.format);
    const normalized = { kind, ...input, cases: isBundle || manifest.format === PREPARED_MINI_APP ? input.cases : isShared ? completionCases(input.cases, completionHarness(manifest))
      : normalizeTeamCases(input.cases, { authored: authored(chosen) }) };
    const encoded = bounded(normalized, TEAM_ACTION_BYTES, 'Action');
    const perform = lease => {
      const historical = () => {
        lease.check(); access(actor, projectId, authorize);
        const saved = savedOperation(actor, projectId, normalized.operationId);
        if (saved && saved.input !== encoded) throw new AppError(409, 'That operation ID belongs to different action details.');
        return saved;
      };
      const prior = historical();
      if (prior) return { receipt: receipt(prior), replayed: true, current: selectionView(projectId) };
      const check = () => {
        lease.check(); access(actor, projectId, authorize);
        const row = revision(projectId, normalized.revisionId);
        current(projectId, normalized.expectedDraftVersion, normalized.revisionId);
        let authority;
         if (prepared) {
           const source = JSON.parse(row.source_bundle);
           requireCompleteExamples(source, manifest);
          authority = currentMiniAppAuthority(actor, projectId, authorize, source);
          currentSemantics(actor, projectId, authorize, source);
        }
        const proof = db.prepare('SELECT * FROM team_evidence WHERE project_id=? AND revision_id=? AND id=?')
          .get(projectId, row.revision_id, normalized.evidenceId);
        if (!proof) throw notFound();
        if (latestEvidence(projectId, row.revision_id)?.id !== proof.id) throw conflict();
         qualify(projectId, row, proof, normalized.cases, undefined, authority?.isolation);
        const cases = isBundle ? Object.values(normalized.cases).flat() : normalized.cases;
        if (isShared && cases.some(c => c.expect?.assigneeId &&
            !db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?').get(projectId, c.expect.assigneeId))) throw conflict();
        if (kind === 'activations') {
          const approval = db.prepare(`SELECT input FROM team_approvals WHERE project_id=? AND revision_id=? AND evidence_id=? AND id=?`)
            .get(projectId, row.revision_id, proof.id, normalized.approvalId);
          if (!approval) throw notFound();
          if (prepared && !matchesSelectionBase(JSON.parse(approval.input))) throw conflict();
        }
      };
      const selectionBase = prepared && JSON.parse(chosen.source_bundle).selectionBase;
      const matchesSelectionBase = action => action.expectedSelectionRevisionId === selectionBase?.revisionId
        && action.expectedSelectionGeneration === selectionBase?.generation;
      const write = () => {
        const duplicate = historical();
        if (duplicate) return { receipt: receipt(duplicate), replayed: true, current: selectionView(projectId) };
        check();
        if (prepared) {
          const selected = selectionView(projectId);
          const first = matchesSelectionBase(normalized) && selected.revisionId === selectionBase.revisionId
            && selected.generation === selectionBase.generation;
          const stopped = !first && kind === 'activations' && stoppedActivation(projectId, normalized.revisionId, selected);
          if (!first && !(stopped && stopped.approvalId === normalized.approvalId && stopped.evidenceId === normalized.evidenceId
              && normalized.expectedSelectionRevisionId === null && normalized.expectedSelectionGeneration === selected.generation)) throw conflict();
        }
        const recordId = randomUUID(), at = new Date().toISOString();
        if (kind === 'approvals') {
          db.prepare(`INSERT INTO team_approvals(id,project_id,revision_id,evidence_id,actor_id,operation_id,input,created_at)
            VALUES (?,?,?,?,?,?,?,?)`).run(recordId, projectId, normalized.revisionId, normalized.evidenceId, actor, normalized.operationId, encoded, at);
        } else {
          const selectionFence = prepared ? ' AND revision_id IS ?' : isShared ? ' AND revision_id IS NULL' : '';
          if (db.prepare(`UPDATE team_selections SET revision_id=? WHERE project_id=? AND generation=?${selectionFence}`)
            .run(normalized.revisionId, projectId, normalized.expectedSelectionGeneration,
              ...(prepared ? [normalized.expectedSelectionRevisionId] : [])).changes !== 1) throw conflict();
          check();
          const selected = selectionView(projectId);
          if (selected.generation !== normalized.expectedSelectionGeneration + 1 || selected.revisionId !== normalized.revisionId) throw conflict();
          db.prepare(`INSERT INTO team_activations(id,project_id,revision_id,approval_id,generation,actor_id,operation_id,input,created_at)
            VALUES (?,?,?,?,?,?,?,?,?)`).run(recordId, projectId, normalized.revisionId, normalized.approvalId,
            selected.generation, actor, normalized.operationId, encoded, at);
        }
        check();
        const saved = historical();
        if (!saved || saved.id !== recordId) throw conflict();
        if (kind === 'activations' && selectionView(projectId).activation?.id !== recordId) throw conflict();
        lease.check();
        return { receipt: receipt(saved), replayed: false, current: selectionView(projectId) };
      };
      return inTransaction ? write() : transaction(db, write);
    };
    return inTransaction ? perform({ check() { signal?.throwIfAborted(); } }) : operation(2000, signal, perform);
  }
  async function control(kind, actor, projectId, input, authorize, { signal } = {}) {
    access(actor, projectId, authorize);
    fields(input, ['operationId', 'targetRevisionId', 'expectedSelectionRevisionId', 'expectedSelectionGeneration']);
    operationId(input.operationId); id(input.targetRevisionId);
    if (input.expectedSelectionRevisionId !== null) id(input.expectedSelectionRevisionId);
    if (!Number.isSafeInteger(input.expectedSelectionGeneration) || input.expectedSelectionGeneration < 0) throw conflict();
    const normalized = { kind, ...input }, encoded = bounded(normalized, 2048, 'Control');
    input = normalized;
    return operation(2000, signal, lease => transaction(db, () => {
      const authority = () => { lease.check(); access(actor, projectId, authorize); };
      authority();
      const prior = savedOperation(actor, projectId, input.operationId);
      if (prior && prior.input !== encoded) throw new AppError(409, 'That operation ID belongs to different action details.');
       if (prior) {
         const target = controlTarget(projectId, input.targetRevisionId);
         return { receipt: receipt(prior), replayed: true, current: selectionView(projectId),
           target: kind === 'deactivations' ? namedStopTarget(projectId, target) : target };
       }
      const before = selectionView(projectId), target = controlTarget(projectId, input.targetRevisionId);
      if (!before.available || before.revisionId !== input.expectedSelectionRevisionId
          || before.generation !== input.expectedSelectionGeneration
          || kind === 'deactivations' && before.revisionId !== target.revisionId
          || kind === 'revocations' && target.revokedAt !== null) throw conflict();
      authority();
      const revokedAt = kind === 'revocations' ? Date.now() : target.revokedAt;
      if (kind === 'revocations' && db.prepare(`UPDATE team_revisions SET revoked_at=?
        WHERE project_id=? AND revision_id=? AND revoked_at IS NULL`).run(revokedAt, projectId, target.revisionId).changes !== 1) throw conflict();
      authority();
      const clears = before.revisionId === target.revisionId;
      if (clears && db.prepare(`UPDATE team_selections SET revision_id=NULL
        WHERE project_id=? AND revision_id=? AND generation=?`).run(projectId, target.revisionId, before.generation).changes !== 1) throw conflict();
      const after = clears ? { available: true, generation: before.generation + 1, revisionId: null, activation: null } : before;
      const resultingTarget = { revisionId: target.revisionId, revokedAt };
      const check = () => {
        authority();
        if (json(selectionView(projectId)) !== json(after) || json(controlTarget(projectId, target.revisionId)) !== json(resultingTarget)) throw conflict();
        authority();
      };
      check();
      const recordId = randomUUID(), result = bounded({ before, after, target: resultingTarget }, 8192, 'Control result');
      db.prepare(`INSERT INTO team_controls(id,kind,project_id,revision_id,actor_id,operation_id,input,result,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(recordId, kind, projectId, target.revisionId, actor, input.operationId, encoded, result, new Date().toISOString());
      check();
      const saved = savedOperation(actor, projectId, input.operationId);
      if (saved?.id !== recordId || saved.input !== encoded || saved.result !== result) throw conflict();
      authority();
       return { receipt: receipt(saved), replayed: false, current: after,
         target: kind === 'deactivations' ? namedStopTarget(projectId, resultingTarget) : resultingTarget };
    }));
  }
  async function compileSources(actor, projectId, params, sources, expected, authorize, { signal } = {}) {
    for (const text of Object.values(sources)) if (text !== null && Buffer.byteLength(text) > 65536) throw new AppError(413, 'Team source exceeds 64 KiB.');
    return operation(25000, signal, async lease => {
      const check = () => { lease.check(); access(actor, projectId, authorize); reviewer(projectId, params); current(projectId, expected, undefined, true); };
      check();
      const compiled = {};
      const compilerPins = load('compiler-provenance.json'), runtimePins = load('provenance.json');
      for (const hook of hooks) {
        if (sources[hook] === null) { compiled[hook] = null; continue; }
        const result = await compiler.compile(Buffer.from(sources[hook]), { signal: lease.signal });
        check();
        if (!(result.artifact instanceof Uint8Array) || !result.artifact.length || result.artifact.length > 1048576
            || !Array.isArray(result.diagnostics) || result.diagnostics.length) throw new AppError(422, 'Every present Team program must compile.');
        const artifact = JSON.parse(Buffer.from(result.artifact).toString('utf8'));
        if (artifact.compiler !== compilerPins.compiler || artifact.sourceDigest !== digest(sources[hook])
            || artifact.modelRef?.digest !== digest(json(teamModel)) || json(artifact.environment) !== json(compilerPins.environment)
            || runtimePins.version !== '0.5.0' || runtimePins.package !== '@keir/runtime-node') throw new AppError(503, 'The Team compiler identity does not match.');
        compiled[hook] = result.artifact;
      }
      const bundle = validateTeamBundle(compiled);
      const sourceBundle = { parameters: params, sources, compiler: compilerPins, runtime: {
        package: runtimePins.package, version: runtimePins.version, sha256: runtimePins.sha256, integrity: runtimePins.integrity },
        hooks: Object.fromEntries(hooks.map(hook => [hook, compiled[hook] === null
          ? { present: false, rawSourceDigest: null, sourceDigest: null, artifactDigest: null, modelRef: null }
          : { present: true, rawSourceDigest: digest(sources[hook]),
            sourceDigest: JSON.parse(Buffer.from(compiled[hook]).toString('utf8')).sourceDigest,
            artifactDigest: digest(compiled[hook]), modelRef: JSON.parse(Buffer.from(compiled[hook]).toString('utf8')).modelRef }])) };
      const sourceText = bounded(sourceBundle, 262144, 'Source bundle');
      const executableIdentity = digest(json({ projectId, modelDigest: bundle.manifest.modelDigest,
        grants: bundle.manifest.grants, sourceBundle }));
      const manifest = { ...bundle.manifest, executableIdentity };
      const manifestText = bounded(manifest, 32768, 'Manifest'), artifactText = bounded(bundle.artifacts, 2097152, 'Artifacts');
      const revisionId = randomUUID();
      transaction(db, () => {
        check();
        db.prepare('INSERT INTO team_revisions(project_id,revision_id,manifest,artifacts,source_bundle) VALUES (?,?,?,?,?)')
          .run(projectId, revisionId, manifestText, artifactText, sourceText);
        check();
        if (db.prepare('UPDATE team_drafts SET revision_id=?,draft_version=draft_version+1 WHERE project_id=? AND draft_version=?')
          .run(revisionId, projectId, expected).changes !== 1) throw conflict();
        lease.check(); access(actor, projectId, authorize); reviewer(projectId, params); current(projectId, expected + 1, revisionId);
      });
      lease.check(); return state(actor, projectId, authorize);
    });
  }
  return {
    state,
    savedWork(actor, projectId) {
      access(actor, projectId);
      const { revision_id } = draft(projectId);
      return {
        legacyDraft: !!revision_id && !shared(revision(projectId, revision_id)),
        revisions: !!db.prepare('SELECT 1 FROM team_revisions WHERE project_id=? LIMIT 1').get(projectId),
      };
    },
    // Retained-format support only: no app route creates these. Native tests use them to build earlier saved work.
    async confirmSharedCompletion(actor, projectId, input, authorize, { signal, saved, checked, prepared } = {}) {
      access(actor, projectId, authorize);
      fields(input, ['expectedDraftVersion', 'expectedSelectionGeneration', 'offer']);
      version(input.expectedDraftVersion); version(input.expectedSelectionGeneration);
      const { source, cases, hook, harness } = completionOffer(input.offer), host = sharedHost('TEAM', harness);
      return operation(15000, signal, async lease => {
        const check = (version, revisionId, allowRevoked = false) => {
          lease.check(); access(actor, projectId, authorize); current(projectId, version, revisionId, allowRevoked);
          if (selectionView(projectId).generation !== input.expectedSelectionGeneration) throw conflict();
        };
        const expected = input.expectedDraftVersion, id = randomUUID();
        const outgoing = draft(projectId).revision_id;
        const checkOutgoing = () => check(expected, outgoing, true);
        checkOutgoing();
        const result = await sharedCompiler.compile(Buffer.from(source), { definition: host, signal: lease.signal });
        checkOutgoing();
        if (!result.artifact) throw new AppError(422, 'The shared completion source did not compile.');
        const manifest = scopedCompletionManifest('TEAM', projectId, source, result.artifact, cases, harness);
        readCompletionManifest('TEAM', projectId, manifest, source, result.artifact, cases);
        prepared?.(manifest.hooks[hook].artifactDigest);
        const sourceBundle = bounded({ parameters: { kind: SHARED_MANIFEST }, source, cases }, 262144, 'Source bundle');
        const art = bounded({ [manifest.hooks[hook].artifactDigest]: Buffer.from(result.artifact).toString('utf8') }, 2097152, 'Artifacts');
        transaction(db, () => {
          checkOutgoing();
          db.prepare('INSERT INTO team_revisions(project_id,revision_id,manifest,artifacts,source_bundle) VALUES (?,?,?,?,?)')
            .run(projectId, id, json(manifest), art, sourceBundle);
          if (db.prepare('UPDATE team_drafts SET revision_id=?,draft_version=draft_version+1 WHERE project_id=? AND draft_version=?')
            .run(id, projectId, expected).changes !== 1) throw conflict();
          check(expected + 1, id);
          saved?.({ revisionId: id, draftVersion: expected + 1 });
        });
        const exact = () => check(expected + 1, id);
        const { binding } = executable(projectId, revision(projectId, id));
        const members = db.prepare('SELECT user_id FROM project_members WHERE project_id=? LIMIT 33').all(projectId);
        if (members.length > 32) throw conflict();
        const report = await checkSharedCompletion(binding, id, actor, members.map(m => m.user_id), exact);
        const evidenceId = randomUUID();
        const proof = { revisionId: id, draftVersion: expected + 1, evidenceId, passed: report.passed,
          eligible: completionProofMatches(binding, id, report) };
        transaction(db, () => {
          exact();
          db.prepare(`INSERT INTO team_evidence(id,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`).run(evidenceId, projectId, id, binding.executableIdentity, manifest.caseDigest, report.harness,
            json(cases), bounded(report, 262144, 'Report'), Number(report.passed), new Date().toISOString());
          checked?.(proof);
          exact();
        });
        return proof;
      });
    },
     sharedCompletionBinding(projectId, revisionId, activationId, manifest) {
       const exact = qualifiedSharedSelection(projectId, revisionId, activationId, manifest);
       if (exact.manifest.hostId || !exact.binding && !exact.bundle && !exact.miniApp) throw conflict();
       return exact.miniApp ?? exact.bundle ?? exact.binding;
     },
     verifyAlternateSelection(actor, projectId, revisionId, activationId, manifest, authorize) {
       const exact = qualifiedSharedSelection(projectId, revisionId, activationId, manifest,
         source => currentMiniAppAuthority(actor, projectId, authorize, source));
       if (!exact.miniApp || !miniAppHost || exact.manifest.hostId !== miniAppHost.id
           || latestEvidence(projectId, revisionId)?.id !== exact.approvalEvidenceId) throw conflict();
       return exact;
     },
     preparedPrior(actor, projectId, authorize, editRevisionId) {
       access(actor, projectId, authorize);
       const { revision_id: draftRevisionId, draft_version: draftVersion } = draft(projectId);
       const revisionId = editRevisionId ?? draftRevisionId;
      if (!revisionId) return null;
      try {
        const row = revision(projectId, revisionId), manifest = JSON.parse(row.manifest);
        const programs = priorPrograms(projectId, row, miniAppHost?.id);
        if (!programs) return { unavailable: true };
         const { agreement, cases, orderedSequence, membersDigest, view, params } = JSON.parse(row.source_bundle);
        if (membersDigest && membersDigest !== digest(json(daymarkTeamMembers(db, projectId)))) return { unavailable: true };
         if (manifest.format === PREPARED_MINI_APP) return { draftVersion, agreement, programs, cases,
           ...(view && { view }), ...(params !== undefined && { params }) };
        // Older ordered evidence can name people; do not export a withdrawn actor or assignee.
        const members = new Map(db.prepare('SELECT user_id,role FROM project_members WHERE project_id=?').all(projectId)
          .map(({ user_id, role }) => [user_id, role]));
        const examples = Array.isArray(cases) ? cases : Object.values(cases).flat();
        if (examples.some(example => example?.expect?.assigneeId && !members.has(example.expect.assigneeId))
            || orderedSequence?.cases.some(example => example.actors.some(({ userId, role }) => members.get(userId) !== role)
              || example.actions.some(action => [action.expect?.assigneeId, action.expect?.childAssigneeId, action.effect?.assigneeId]
                .some(id => id && !members.has(id))))) return { unavailable: true };
        const historicalExamples = { cases, ...(orderedSequence && { orderedSequence }) };
        return Buffer.byteLength(json({ programs, historicalExamples })) <= 32768
          ? { draftVersion, programs, cases: [], historicalExamples } : { unavailable: true };
      } catch { return { unavailable: true }; }
    },
    validatePreparedPlan,
     prepareMiniApp(actor, projectId, { base, source, artifacts, bundleDigest, hostId, isolationDigest }, authorize,
       { signal, saved, checked, recheck = false } = {}) {
      access(actor, projectId, authorize);
      version(base.draftVersion);
      version(base.generation);
      if (base.selectionRevisionId !== null) id(base.selectionRevisionId);
      if (hostId !== undefined && hostId !== miniAppHost?.id) throw conflict();
       const members = !hostId && source.programs.some(({ entrypoint }) => entrypoint !== BEFORE_CREATE)
         ? daymarkTeamMembers(db, projectId) : null;
       const nestedIsolation = members && { ...teamNestedIsolation, members };
       const nested = recheck ? source.proofVersion === teamNestedProofVersion
         : nestedIsolation && (usesSaveThenClearDue(source.cases) || source.review?.dependencies?.some(({ links }) =>
           links.some(link => linkWitness(link, nestedIsolation).writeStep !== undefined)));
       if (nested && !recheck && isolationDigest !== digest(json(nestedIsolation))) throw conflict();
       source = { ...source, parameters: { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) },
         ...(hostId && { isolationDigest }),
         ...(members && { membersDigest: digest(json(members)) }), proofVersion: nested ? teamNestedProofVersion : 2,
         selectionBase: { revisionId: base.selectionRevisionId, generation: base.generation } };
         const revisionId = randomUUID();
         const check = (draftVersion, expectedRevision, allowRevoked = false) => {
           signal?.throwIfAborted(); access(actor, projectId, authorize);
          const authority = currentMiniAppAuthority(actor, projectId, authorize, source);
          currentSemantics(actor, projectId, authorize, source);
          current(projectId, draftVersion, expectedRevision, allowRevoked);
          const selected = selectionView(projectId);
          if (selected.generation !== base.generation || selected.revisionId !== base.selectionRevisionId) throw conflict();
          if (selected.revisionId && !selected.activation) throw conflict();
          if (recheck && sourceRevoked(projectId, base.revisionId)) throw conflict();
          return authority;
        };
        const before = () => check(base.draftVersion, base.revisionId, true);
        const after = () => check(base.draftVersion + 1, revisionId);
        const authority = before();
        if (hostId) {
          validateScopedOperations(source.cases, authority.isolation, authority.entries);
          validateTeamMiniAppSize(source.cases, base);
          miniAppHost.validatePlan({ actor, target: `TEAM:${projectId}`, authorize, programs: source.programs, cases: source.cases, base });
          if (base.selectionRevisionId && JSON.parse(revision(projectId, base.selectionRevisionId).manifest).hostId !== hostId)
            throw conflict();
        } else validatePreparedPlan(actor, projectId, source.programs, source.cases, base);
        const bundle = readTeamMiniApp(projectId, source, artifacts, undefined, miniAppHost);
        if (bundle.bundleDigest !== bundleDigest) throw conflict();
        const manifest = json(bundle.manifest);
        const sourceText = bounded(source, 262144, 'Mini-app source');
        const artifactText = bounded(Object.fromEntries(Object.entries(bundle.bindings)
          .map(([hook, { artifact }]) => [hook, artifact.toString('utf8')])), 2097152, 'Mini-app artifacts');
         const save = () => {
          before();
          db.prepare('INSERT INTO team_revisions(project_id,revision_id,manifest,artifacts,source_bundle) VALUES (?,?,?,?,?)')
            .run(projectId, revisionId, manifest, artifactText, sourceText);
          if (db.prepare('UPDATE team_drafts SET revision_id=?,draft_version=draft_version+1 WHERE project_id=? AND draft_version=?')
            .run(revisionId, projectId, base.draftVersion).changes !== 1) throw conflict();
           after();
           saved?.({ revisionId, draftVersion: base.draftVersion + 1 });
           return revisionId;
         };
         async function checkExamples(fence, checkSignal) {
           const report = await checkMiniApp(bundle, actor, fence, checkSignal, miniAppHost,
             authority?.isolation ?? (nested ? nestedIsolation : members && { ...teamEventIsolation, members }));
           if (!miniAppReportMatches(bundle, report)) throw conflict();
           return report;
         }
          const eligible = report => completeNativeExamples(source, bundle.manifest) && miniAppEligible(bundle, report, authority?.isolation);
         function record(id, report) {
           after();
           if (id !== revisionId) throw conflict();
           const result = checkReceipt(id, base.draftVersion + 1, report, eligible(report));
          db.prepare(`INSERT INTO team_evidence(id,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(result.evidenceId, projectId, revisionId, bundle.executableIdentity, bundle.manifest.caseDigest,
            PREPARED_MINI_APP, json(bundle.cases), bounded(report, 262144, 'Mini-app report'), Number(report.passed), new Date().toISOString());
           checked?.(result);
           after();
           return result;
         }
         const activate = result => {
           const input = { revisionId, evidenceId: result.evidenceId, expectedDraftVersion: result.draftVersion, cases: bundle.cases,
             expectedSelectionGeneration: base.generation, expectedSelectionRevisionId: base.selectionRevisionId };
           const approval = choose('approvals', actor, projectId, { ...input, operationId: randomUUID() }, authorize, { signal, inTransaction: true });
           const activation = choose('activations', actor, projectId, { ...input, operationId: randomUUID(),
             approvalId: approval.receipt.id }, authorize, { signal, inTransaction: true });
           return { approvalId: approval.receipt.id, activationId: activation.receipt.id, generation: activation.current.generation };
         };
         return { bundle, before, after, save, check: checkExamples, eligible, record, activate };
     },
     async confirmPreparedMiniApp(actor, projectId, proposal, authorize, controls = {}) {
       return operation(15000, controls.signal, async lease => {
         const prepared = this.prepareMiniApp(actor, projectId, proposal, authorize, { ...controls, signal: lease.signal });
         const id = transaction(db, prepared.save);
         const report = await prepared.check(() => { lease.check(); prepared.after(); }, lease.signal);
         return transaction(db, () => { lease.check(); return prepared.record(id, report); });
       });
    },
    stoppedActivation(projectId, revisionId) { return stoppedActivation(projectId, revisionId); },
    wasActivated, sourceRevoked,
    // The check is intact, but its examples never reach every part of the rule. Running them again cannot change that.
    examplesFallShort(actor, projectId, revisionId) {
      access(actor, projectId);
      try {
        const { miniApp, source } = executable(projectId, revision(projectId, revisionId)), report = JSON.parse(latestEvidence(projectId, revisionId).report);
        const authority = currentMiniAppAuthority(actor, projectId, undefined, source);
         return miniAppReportMatches(miniApp, report)
           && (!completeNativeExamples(source, miniApp.manifest) || !miniAppEligible(miniApp, report, authority?.isolation));
      } catch { return false; }
    },
    // Checks the exact saved source again after the selection or members changed. No assistant is involved; the result needs its own approval.
    async recheckPreparedMiniApp(actor, projectId, { revisionId, draftVersion, generation, selectionRevisionId }, authorize, controls = {}) {
      access(actor, projectId, authorize);
      const row = revision(projectId, id(revisionId)), { manifest, miniApp, source } = executable(projectId, row);
      if (!miniApp || sourceRevoked(projectId, revisionId)) throw conflict();
      return this.confirmPreparedMiniApp(actor, projectId, { base: { draftVersion, revisionId, generation, selectionRevisionId }, source,
        artifacts: JSON.parse(row.artifacts), bundleDigest: manifest.bundleDigest, hostId: manifest.hostId, isolationDigest: source.isolationDigest },
      authorize, { ...controls, recheck: true });
    },
     async observeSelectedMiniApp(actor, projectId, input, authorize, { signal } = {}) {
       access(actor, projectId, authorize);
       const selected = selectionView(projectId);
       if (!selected.revisionId || !selected.activation || !miniAppHost) throw conflict();
       const row = revision(projectId, selected.revisionId);
       const exact = this.verifyAlternateSelection(actor, projectId, selected.revisionId, selected.activation.id, row.manifest, authorize);
      const check = () => {
        signal?.throwIfAborted();
        access(actor, projectId, authorize);
        const authority = currentMiniAppAuthority(actor, projectId, authorize, exact.source);
        const current = selectionView(projectId);
        if (current.revisionId !== selected.revisionId || current.generation !== selected.generation) throw conflict();
        return authority;
      };
      const { initial, actions } = input;
      const { isolation, entries } = check();
      validateScopedOperations([{ initial, actions }], isolation, entries, { checkExpected: false });
      return observePreparedCase(exact.miniApp, { actor, initial, actions, caseDigest: digest(json({ initial, actions })), check, signal, isolation }, miniAppHost);
    },
    async confirmTaskBundle(actor, projectId, input, authorize, { signal, saved, checked, prepared } = {}) {
      access(actor, projectId, authorize);
       fields(input, ['expectedDraftVersion', 'expectedSelectionGeneration', 'offer', ...(Object.hasOwn(input, 'format') ? ['format'] : []),
          ...(Object.hasOwn(input, 'harness') ? ['harness'] : []), ...(Object.hasOwn(input, 'orderedSequence') ? ['orderedSequence'] : [])]);
      if (!issueTeamCoreBusiness && input.harness === TEAM_CORE_BUSINESS_CHECK) throw conflict();
      version(input.expectedDraftVersion); version(input.expectedSelectionGeneration);
      return operation(15000, signal, async lease => {
        const expected = input.expectedDraftVersion, id = randomUUID(), outgoing = draft(projectId).revision_id;
        const sequence = input.orderedSequence;
         const ordered = orderedTeamCheck(input.harness);
        if (ordered && (!sequence || !prepared)) throw conflict();
        let verifiedActors = [];
        const check = (version, revisionId, allowRevoked = false) => {
          lease.check(); access(actor, projectId, authorize); current(projectId, version, revisionId, allowRevoked);
          if (selectionView(projectId).generation !== input.expectedSelectionGeneration) throw conflict();
          if (ordered) {
            const role = db.prepare('SELECT role FROM project_members WHERE project_id=? AND user_id=?');
            if (verifiedActors.some(({ userId, role: expected }) => role.get(projectId, userId)?.role !== expected)) throw conflict();
          }
        };
        const before = () => check(expected, outgoing, true), after = () => check(expected + 1, id);
           const bundle = await compileTaskBundle(sharedCompiler, 'TEAM', projectId, input.offer, before, lease.signal,
             input.format ?? BUNDLE_MANIFEST, input.harness, sequence);
         if (ordered) {
           verifiedActors = bundle.sequence.cases.flatMap(c => c.actors);
           before();
         }
        prepared?.(bundle.executableIdentity);
        const { manifest, sources, cases, artifacts } = bundle;
          const source = bounded({ parameters: { kind: manifest.format }, sources, cases,
            ...(ordered && { orderedSequence: bundle.sequence }) }, 262144, 'Source bundle');
         const bytes = bounded(Object.fromEntries(presentHooks(manifest).map(hook => [manifest.hooks[hook].artifactDigest,
          Buffer.from(artifacts[hook]).toString('utf8')])), 2097152, 'Artifacts');
        transaction(db, () => {
          before();
          db.prepare('INSERT INTO team_revisions(project_id,revision_id,manifest,artifacts,source_bundle) VALUES (?,?,?,?,?)')
            .run(projectId, id, json(manifest), bytes, source);
          if (db.prepare('UPDATE team_drafts SET revision_id=?,draft_version=draft_version+1 WHERE project_id=? AND draft_version=?')
            .run(id, projectId, expected).changes !== 1) throw conflict();
          after(); saved?.({ revisionId: id, draftVersion: expected + 1 });
        });
        const members = db.prepare('SELECT user_id FROM project_members WHERE project_id=? LIMIT 33').all(projectId);
        if (members.length > 32) throw conflict();
         const report = await checkTaskBundle(bundle, id, actor, members.map(m => m.user_id), after, lease), evidenceId = randomUUID();
        const proof = { revisionId: id, draftVersion: expected + 1, evidenceId, passed: report.passed, eligible: report.eligible };
        transaction(db, () => {
          after();
          db.prepare(`INSERT INTO team_evidence(id,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(evidenceId, projectId, id, bundle.executableIdentity, manifest.caseDigest, report.harness,
            json(cases), bounded(report, 262144, 'Report'), Number(report.passed), new Date().toISOString());
          checked?.(proof); after();
        });
        return proof;
      });
    },
    // Retained-format support only: no app route creates these. Native tests use them to build earlier saved work.
    async proposeAuthored(actor, projectId, input, authorize, context) {
      access(actor, projectId, authorize);
      fields(input, ['expectedDraftVersion', 'bindings', 'agreement']);
      version(input.expectedDraftVersion); fields(input.bindings, TEAM_BINDINGS);
      const agreement = normalizeTeamAgreement(input.agreement), sources = {};
      for (const hook of hooks) {
        const value = input.bindings[hook], required = agreement.claims.some(c => c.hook === hook);
        if (value === null) { if (required) throw new AppError(400, 'An agreed required binding cannot be absent.'); sources[hook] = null; }
        else {
          if (!required || typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > 65536) throw new AppError(400, 'Each present binding needs bounded JSON source and its own agreed claim.');
          try { sources[hook] = json(JSON.parse(value)); } catch { throw new AppError(400, 'Team authored bindings use JSON source.'); }
        }
      }
      return compileSources(actor, projectId, { kind: 'authored-team/1', qualificationPolicy: TEAM_QUALIFICATION, agreement }, sources, input.expectedDraftVersion, authorize, context);
    },
     async approve(actor, projectId, input, authorize, context) { return choose('approvals', actor, projectId, input, authorize, context); },
     async activate(actor, projectId, input, authorize, context) { return choose('activations', actor, projectId, input, authorize, context); },
    deactivate(actor, projectId, input, authorize, context) { return control('deactivations', actor, projectId, input, authorize, context); },
    revoke(actor, projectId, input, authorize, context) { return control('revocations', actor, projectId, input, authorize, context); },
    revisions(actor, projectId, query, authorize) {
      access(actor, projectId, authorize);
      if (!query || Object.keys(query).some(key => key !== 'after')) throw new AppError(400, 'Use only the revision cursor.');
      const after = Object.hasOwn(query, 'after') ? id(query.after) : '';
      const rows = db.prepare(`SELECT r.revision_id AS revisionId,r.revoked_at AS revokedAt,
         substr(coalesce(json_extract(r.source_bundle,'$.parameters.agreement.summary'),
           json_extract(r.source_bundle,'$.parameters.title')),1,160) AS behavior,
        r.revision_id IS s.revision_id AS current,r.revision_id IS d.revision_id AS draft,
        (SELECT count(*) FROM team_admissions a JOIN tasks t ON t.id=a.source_task_id
          WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id AND t.status='open') AS openRoots,
        (SELECT count(*) FROM team_admissions a WHERE a.project_id=r.project_id AND a.revision_id=r.revision_id
          AND a.state IN ('PENDING','STARTED')) AS pendingEffects
        FROM team_revisions r LEFT JOIN team_selections s ON s.project_id=r.project_id
        LEFT JOIN team_drafts d ON d.project_id=r.project_id
        WHERE r.project_id=? AND r.revision_id>? ORDER BY r.revision_id LIMIT 21`).all(projectId, after);
      const items = rows.slice(0, 20).map(r => ({ ...r, current: !!r.current, draft: !!r.draft, revoked: r.revokedAt !== null }));
      const current = selectionView(projectId);
      access(actor, projectId, authorize);
      return { items, next: rows.length > 20 ? items.at(-1).revisionId : null, selection: current };
    },
    readOperation(actor, projectId, op, authorize) {
      access(actor, projectId, authorize);
      const saved = savedOperation(actor, projectId, operationId(op));
      const current = selectionView(projectId);
      access(actor, projectId, authorize);
       const target = saved && ['deactivations', 'revocations'].includes(saved.kind) && controlTarget(projectId, saved.revision_id);
       return { receipt: saved ? receipt(saved) : null, current,
         ...(target && { target: saved.kind === 'deactivations' ? namedStopTarget(projectId, target) : target }) };
    },
    // What any member may know: when the rule in use acts and what it does. Its source, examples and discussions stay with admins.
    rulesInUse(actor, projectId) {
      if (projectAccess(db, actor, id(projectId)).mode !== 'TEAM') throw notFound();
      const selected = db.prepare(`SELECT r.source_bundle AS source FROM team_selections s JOIN team_revisions r
        ON r.project_id=s.project_id AND r.revision_id=s.revision_id WHERE s.project_id=?`).get(projectId);
      if (!selected) return { inUse: false, rules: [] };
      const rules = JSON.parse(selected.source)?.review?.rules ?? [];
      return { inUse: true, rules: rules.map(({ entrypoint, event, refuses, actions }) => ({ entrypoint, event, ...(refuses && { refuses }),
        actions: actions.map(({ does, when, values }) => ({ does, when, values })) })) };
    },
    source(actor, projectId, revisionId, authorize) {
      access(actor, projectId, authorize);
      const row = revision(projectId, revisionId);
      const value = { ...summary(row), sourceBundle: JSON.parse(row.source_bundle), artifacts: JSON.parse(row.artifacts) };
      bounded(value, 2400000, 'Source response'); access(actor, projectId, authorize);
      return value;
    },
    evidence(actor, projectId, evidenceId, authorize) {
      access(actor, projectId, authorize);
      const row = db.prepare('SELECT * FROM team_evidence WHERE project_id=? AND id=?').get(projectId, id(evidenceId));
      if (!row) throw notFound();
      const value = { id: row.id, revisionId: row.revision_id, executableIdentity: row.executable_identity,
        caseDigest: row.case_digest, harness: row.harness, cases: JSON.parse(row.cases), report: JSON.parse(row.report), passed: Boolean(row.passed) };
      if (row.harness === PREPARED_MINI_APP) {
        const { miniApp } = executable(projectId, revision(projectId, row.revision_id));
        if (!miniApp || row.executable_identity !== miniApp.executableIdentity || row.case_digest !== miniApp.manifest.caseDigest
            || row.cases !== json(miniApp.cases) || value.passed !== value.report?.passed
             || !miniAppReportMatches(miniApp, value.report)) throw conflict();
      }
      bounded(value, 300000, 'Evidence response'); access(actor, projectId, authorize);
      return value;
    },
    async propose(actor, projectId, input, authorize, { signal } = {}) {
      access(actor, projectId, authorize);
      const params = parameters(input), expected = input.expectedDraftVersion;
      const programs = JSON.parse(template), domain = { ...teamModel.domain, fingerprint: digest(json(teamModel)) };
      programs[0].steps[1].args.assigneeId.literal = params.reviewerId;
      programs[0].steps[1].args.title.literal = params.title;
      const sources = Object.fromEntries(programs.map(p => [p.entrypoint, json({ language: 'keir/3', domain, ...p })]));
      return compileSources(actor, projectId, params, sources, expected, authorize, { signal });
    },
    async simulate(actor, projectId, input, authorize, { signal } = {}) {
      access(actor, projectId, authorize);
      fields(input, ['expectedDraftVersion', 'revisionId', 'cases']);
      version(input.expectedDraftVersion); id(input.revisionId);
      const candidate = revision(projectId, input.revisionId);
      if (shared(candidate)) throw conflict();
      const isAuthored = authored(candidate);
      const cases = normalizeTeamCases(input.cases, { authored: isAuthored }), expected = input.expectedDraftVersion, revisionId = input.revisionId;
      bounded({ expectedDraftVersion: expected, revisionId, cases }, 32768, 'Simulation');
      current(projectId, expected, revisionId);
      const row = revision(projectId, revisionId), manifest = JSON.parse(row.manifest), source = JSON.parse(row.source_bundle);
      reviewer(projectId, source.parameters);
      if (simulations.has(projectId) || simulationCount >= 2) throw new AppError(409, 'A Team simulation is already running. Read saved state before trying again.');
      if (closed || signal?.aborted) throw conflict();
      simulations.add(projectId); simulationCount++;
      try {
        return await operation(15000, signal, async lease => {
          const check = () => {
            lease.check(); access(actor, projectId, authorize); reviewer(projectId, source.parameters); current(projectId, expected, revisionId);
            if (revision(projectId, revisionId).revoked_at !== null) throw conflict();
          };
          check();
          if (isAuthored) executable(projectId, row);
          const report = await simulate({ projectId, revisionId, manifest, artifacts: JSON.parse(row.artifacts), parameters: source.parameters, cases },
            { ...lease, check });
          check();
          if (isAuthored) executable(projectId, revision(projectId, revisionId));
          if (!report || report.harness !== TEAM_HARNESS || typeof report.passed !== 'boolean'
              || report.cases?.length !== cases.length || report.passed !== report.cases.every(c => c.passed === true)) throw conflict();
          if (isAuthored) report.qualification = qualifyAuthoredTeam({ agreement: source.parameters.agreement, cases, report, manifest,
            artifacts: JSON.parse(row.artifacts), projectId });
          const reportText = bounded(report, 262144, 'Simulation report'), casesText = bounded(cases, 32768, 'Cases');
          const evidenceId = randomUUID(), caseDigest = digest(casesText);
          transaction(db, () => {
            check();
            db.prepare(`INSERT INTO team_evidence(id,project_id,revision_id,executable_identity,case_digest,harness,cases,report,passed,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(evidenceId, projectId, revisionId, manifest.executableIdentity,
              caseDigest, TEAM_HARNESS, casesText, reportText, Number(report.passed), new Date().toISOString());
            check();
          });
          lease.check();
          return { ...state(actor, projectId, authorize), evidenceId };
        });
      } finally { simulations.delete(projectId); simulationCount--; }
    },
    async close() {
      closed = true;
      const pending = [...operations];
      for (const op of pending) op.controller.abort();
      await Promise.allSettled(pending.map(op => op.done));
    },
  };
}
