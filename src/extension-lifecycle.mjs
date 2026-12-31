import { randomUUID } from 'node:crypto';
import { AppError, notFound, transaction, revokeTaskAdmissions } from './data.mjs';
import { loadHost, readCurrentDefinition, readDefinitionForPins, definitionForPins, authoringDefinition, personalReviewDefinition, admitArtifact, verifyRuntimePackage, withRuntimePackageCheck, digest, json, definitionKey, BEFORE_CREATE, TASK_CREATED, TASK_HOOK, TASK_HOOKS, TASK_DEFINITION } from './extension-catalog.mjs';
import { runTaskEffectSimulation, taskEffectProofMatches, preflightTaskEffectScenarios, taskEffectExpected, taskEffectVersions, noncanonicalTagScenarios } from './task-effect-simulation.mjs';
import { taskRuleDescription } from './task-rule-description.mjs';
import { evidenceSummary } from './authoring-example.mjs';
import { SHARED_MANIFEST, completionOffer, completionProofMatches, completionReportMatches, readCompletionManifest, scopedCompletionManifest, sharedHook, sharedHost } from './shared-completion-contract.mjs';
import { checkSharedCompletion } from './shared-completion.mjs';
import { BUNDLE_MANIFEST, COMPOSED_MANIFEST, isTaskBundle, bundleDescriptionOptions, bundleHooks, presentHooks, primaryHook, cachedBundleProof, cachedTaskBundle, checkTaskBundle, compileTaskBundle } from './shared-task-bundle.mjs';
import { checkMiniApp, completeNativeExamples, miniAppEligible, miniAppReportMatches, preparedPersonalPins, readPersonalMiniApp, validatePersonalMiniAppPlan } from './mini-app-native-check.mjs';
import { canForkReviewSettings, currentReviewSettings, SHARED_PACKET_PIN } from './preparation-packet.mjs';
import { PREPARED_MINI_APP, PreparationError } from './mini-app-preparation.mjs';
import { checkReceipt } from '@keir/authoring/verification';
import { collectionExampleFacts } from '@keir/authoring/review-collection';
import { daymarkSemantics, requireCompatibleSemantics, semanticsStatus } from './host-semantics.mjs';
import { PERSONAL_REVIEW, PERSONAL_REVIEW_SAMPLE_PROJECT, personalCollectionDeclaration, rankedCollectionDeclaration,
  reviewProjectPresentation, unavailableReviewProject, reviewSettingsProjects, usesReviewSettings, validPersonalReviewResult,
  validRankingSettings } from './personal-review.mjs';

const conflict = () => { throw new AppError(409, 'This extension changed. Review the current version before trying again.'); };
const completeDraftExamples = item => !item?.miniApp || completeNativeExamples(item.sourceBundle, item.miniApp.manifest);
function requireCompleteExamples(item) {
  if (!completeDraftExamples(item))
    throw new AppError(409, 'The task examples do not verify the full rule. Revise the rule before approving or turning it on.');
}
const deleted = () => { const error = new AppError(410, 'This customization was deleted. Return to your customizations.'); error.code = 'CUSTOMIZATION_DELETED'; throw error; };
const retired = () => { throw Object.assign(new AppError(410, 'This earlier customization is read-only. Start a new customization to change task behavior.'), { code: 'LEGACY_CUSTOMIZATION_RETIRED' }); };
const abort = signal => { if (signal?.aborted) throw new AppError(499, 'Preparation stopped. Check saved state before trying again.'); };
export const sharedStudioCreationHash = operationId => digest('shared-studio-personal:' + operationId);
export const UNNAMED = 'Untitled customization';
// A short name for what a rule does, taken only from the host's review of it. Conditions stay in the review itself.
export function ruleName(rules) {
  if (!rules?.length) return;
  const name = detail => rules.map(({ event, refuses, actions }) => {
    const parts = [...(refuses && refuses.when !== 'never' ? ['may stop the action'] : []), ...actions.map(({ does, values }) => {
      const quoted = detail && values.find(({ value }) => /^“[^”]+”$/.test(value));
      return `${does[0].toLowerCase()}${does.slice(1)}${quoted ? `, ${quoted.label} ${quoted.value}` : ''}`;
    })];
    return parts.length ? `${event}: ${parts.join('; ')}` : event;
  }).join(' · ');
  const full = name(true);
  return full.length <= 100 ? full : name(false);
}
// Every condition form a prepared rule can use, so a list never shows less than Studio does.
const miniAppDescriptionOptions = Object.freeze({ positiveSameProjectLookup: true, sourceComposition: true, groupedGuardLookup: true,
  priorityInequality: true, afterSavePriorityInequality: true, triggerDuePresence: true });
const preparedPrimary = manifest => [TASK_HOOK, TASK_CREATED, BEFORE_CREATE, PERSONAL_REVIEW].find(hook => Object.hasOwn(manifest.hooks, hook));
function sharedStudioItem(state, revision) {
  if (!revision) return state.hook_id === PERSONAL_REVIEW
    || !!state.creation_operation_id && state.creation_hash === sharedStudioCreationHash(state.creation_operation_id);
  try {
    const format = JSON.parse(revision.identity)?.format;
    return format === PREPARED_MINI_APP || format === SHARED_MANIFEST || isTaskBundle(format);
  } catch { return false; }
}
export function createLifecycle(db, { runTaskSimulation = runTaskEffectSimulation, compiler, semantics = daymarkSemantics } = {}) {
  const readTaskBundle = cachedTaskBundle(), verifiedBundleProof = cachedBundleProof();
  // Live guards recheck the same artifact several times within the native save deadline.
  // Cache only exact admitted bytes, including the item link and persisted metadata.
  const preparedReads = new Map();
  const hosts = new Map(), savedDefinitions = new Map(), availableDefinitions = new Set();
  for (const hook of TASK_HOOKS) {
    try {
      const definition = loadHost(hook);
      hosts.set(hook, definition); availableDefinitions.add(definitionKey(definition.pins));
    } catch { /* Native tasks remain available without the extension model. */ }
    try {
      const definition = hosts.get(hook) ?? readCurrentDefinition(hook);
      savedDefinitions.set(definitionKey(definition.pins), definition);
    } catch { /* Unknown saved definitions stay unavailable. */ }
  }
  const host = hosts.get(TASK_HOOK);
  const simulations = new Set();
  function content(row) { return db.prepare('SELECT * FROM extension_authored WHERE owner_id=? AND revision_id=?').get(row.owner_id, row.id); }
  function authoredPins(value, definition = host) {
    if (!definition) throw new Error('Host unavailable');
    // Status reads verify host-owned byte pins; compile, simulation and live preparation perform native admission.
    const artifact = JSON.parse(Buffer.from(value.artifact).toString('utf8'));
    if (!/^sha256:[0-9a-f]{64}$/.test(artifact.sourceDigest)) throw new Error('Invalid source identity');
    return { ...definition.pins, rawSourceDigest: digest(value.source), compiledSourceDigest: artifact.sourceDigest,
      artifactDigest: digest(value.artifact), suiteDigest: value.suite === null ? null : digest(value.suite),
      fixture: taskEffectVersions(definition).fixtureVersion };
  }
  function matchesHost(candidate, pins) {
    return candidate && pins?.hook === candidate.pins.hook && !Object.hasOwn(pins, 'profile')
      && Object.entries(candidate.pins).every(([key, value]) => json(pins[key]) === json(value));
  }
  function definition(row) {
    const identity = JSON.parse(row.identity), pins = identity.format === SHARED_MANIFEST ? identity.hooks?.[sharedHook(identity)]
      : isTaskBundle(identity.format) ? identity.hooks[primaryHook(identity)] : identity;
    const key = definitionKey(pins);
    if (!savedDefinitions.has(key)) {
      savedDefinitions.set(key, readDefinitionForPins(pins));
      try { definitionForPins(pins); availableDefinitions.add(key); }
      catch { /* Saved source and proof remain readable without execution dependencies. */ }
    }
    const saved = savedDefinitions.get(key);
    if (!matchesHost(saved, pins)) throw new Error('Host definition mismatch');
    return saved;
  }
  function sharedBinding(row, value = content(row)) {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value.source);
    return readCompletionManifest('PERSONAL', row.owner_id, JSON.parse(row.identity), source,
      value.artifact, JSON.parse(value.suite));
  }
  function personalBundle(row, value, manifest) {
    const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const primary = primaryHook(manifest);
    const sources = { [primary]: decode(value.source) }, artifacts = { [primary]: value.artifact };
    for (const part of db.prepare('SELECT hook_id,source,artifact FROM shared_personal_hook_payloads WHERE owner_id=? AND revision_id=?').all(row.owner_id, row.id)) {
      if (Object.hasOwn(sources, part.hook_id)) conflict();
      sources[part.hook_id] = decode(part.source);
      artifacts[part.hook_id] = part.artifact;
    }
    return readTaskBundle('PERSONAL', row.owner_id, sources, artifacts, JSON.parse(value.suite), manifest);
  }
  const bundlePins = (bundle, hook, approvedEvidenceId) => ({ ...bundle.manifest.hooks[hook], format: bundle.manifest.format,
    manifestDigest: bundle.executableIdentity, suiteDigest: bundle.manifest.caseDigest, approvedEvidenceId,
    ...(bundle.manifest.format === COMPOSED_MANIFEST && { lifetimeCompletion: !!bundle.bindings[TASK_HOOK] && presentHooks(bundle.manifest).length > 1 }) });
  function stored(row) {
    if (row?.template_id !== 'authored') return null;
    try {
      const value = content(row);
      if (!value) return null;
      const savedPins = JSON.parse(row.identity), legacy = savedPins.modelRef?.format === 'keir-dcm/1';
      if (savedPins.format === PREPARED_MINI_APP) {
        const extension = db.prepare('SELECT extension_id FROM extension_revision_links WHERE owner_id=? AND revision_id=?').get(row.owner_id, row.id);
        const primary = preparedPrimary(savedPins);
        const parts = { [primary]: value };
        for (const part of db.prepare('SELECT hook_id,source,artifact FROM shared_personal_hook_payloads WHERE owner_id=? AND revision_id=?').all(row.owner_id, row.id)) {
          if (Object.hasOwn(parts, part.hook_id)) conflict();
          parts[part.hook_id] = part;
        }
        const key = json([row.owner_id, extension.extension_id, row.id, row.identity, value.label, digest(value.suite),
          Object.fromEntries(Object.entries(parts).map(([hook, part]) => [hook, [digest(part.source), digest(part.artifact)]]))]);
        if (preparedReads.has(key)) return preparedReads.get(key);
        const { model, programs, ...metadata } = JSON.parse(value.suite);
        const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const source = decode(value.source);
        const sourceBundle = { ...metadata, programs: (programs ?? [{ model, entrypoint: BEFORE_CREATE }])
          .map(program => ({ ...program, source: decode(parts[program.entrypoint].source) })) };
        const miniApp = readPersonalMiniApp(extension.extension_id, sourceBundle,
          Object.fromEntries(Object.entries(parts).map(([hook, part]) => [hook, part.artifact])), savedPins);
        const binding = miniApp.bindings[primary], pins = preparedPersonalPins(miniApp, primary);
        const result = { label: value.label, identity: row.identity, source, artifactBytes: binding.artifact, sourceBundle, miniApp, binding, pins };
        if (preparedReads.size === 8) preparedReads.delete(preparedReads.keys().next().value);
        preparedReads.set(key, result);
        return result;
      }
      if (isTaskBundle(savedPins.format)) {
        const bundle = personalBundle(row, value, savedPins);
        const primary = primaryHook(savedPins);
        definition(row);
        return { id: row.id, kind: 'authored', label: value.label, identity: row.identity, bundle, binding: bundle.bindings[primary],
          pins: bundlePins(bundle, primary), artifactBytes: Buffer.from(value.artifact), source: Buffer.from(value.source).toString('utf8'), suite: value.suite };
      }
      if (savedPins.format === SHARED_MANIFEST) {
        const binding = sharedBinding(row, value);
        definition(row);
        const pins = { ...binding.manifest.hooks[binding.hook], format: SHARED_MANIFEST, manifestDigest: binding.executableIdentity,
          suiteDigest: binding.manifest.caseDigest };
        return { id: row.id, kind: 'authored', label: value.label, identity: row.identity, pins, binding,
          artifactBytes: Buffer.from(value.artifact), source: Buffer.from(value.source).toString('utf8'), suite: value.suite };
      }
      if (Object.hasOwn(savedPins, 'format')) return null;
      const pins = legacy ? savedPins : authoredPins(value, definition(row));
      if (legacy) {
        const artifact = JSON.parse(Buffer.from(value.artifact).toString('utf8'));
        if (artifact.format !== 'keir-artifact/1' || artifact.entrypoint !== pins.hook
            || pins.rawSourceDigest !== digest(value.source) || pins.artifactDigest !== digest(value.artifact)
            || pins.compiledSourceDigest !== artifact.sourceDigest || pins.suiteDigest !== (value.suite === null ? null : digest(value.suite))) return null;
      } else if (row.identity !== json(pins)) return null;
      return { id: row.id, kind: 'authored', label: value.label, identity: row.identity, pins,
        artifactBytes: Buffer.from(value.artifact), source: Buffer.from(value.source).toString('utf8'), suite: value.suite, legacy };
    } catch { return null; }
  }
  function revision(owner, id, extensionId) {
    const row = extensionId === undefined
      ? db.prepare('SELECT * FROM extension_revisions WHERE owner_id=? AND id=?').get(owner, id)
      : db.prepare('SELECT r.* FROM extension_revisions r JOIN extension_revision_links l ON l.revision_id=r.id AND l.owner_id=r.owner_id WHERE r.owner_id=? AND r.id=? AND l.extension_id=?').get(owner, id, extensionId);
    if (!row) throw notFound();
    return row;
  }
  function valid(row) {
    try { const item = stored(row); return !!item && !item.legacy && (!!item.miniApp || availableDefinitions.has(definitionKey(item.pins))); }
    catch { return false; }
  }
  function description(row, item) {
    if (item?.legacy) return undefined;
    try {
      if (item) {
        const manifest = item.bundle?.manifest;
        const primary = taskRuleDescription(JSON.parse(item.artifactBytes.toString('utf8')), item.miniApp ? item.binding.host : definition(row),
           item.miniApp ? miniAppDescriptionOptions : manifest && bundleDescriptionOptions(manifest));
        const hooks = item.miniApp ? Object.keys(item.miniApp.bindings) : manifest ? presentHooks(manifest) : [];
        if (hooks.length > 1 && primary.coverage !== 'unavailable')
          return { ...primary, coverage: 'partial', reason: 'PRIMARY_HOOK_ONLY' };
        return primary;
      }
    } catch { /* Unverified descriptions never borrow another revision's facts. */ }
    return { coverage: 'unavailable', reason: 'IDENTITY_UNAVAILABLE' };
  }
  function view(row) {
    if (!row) return null;
    let pins = {};
    try { pins = JSON.parse(row.identity); } catch { /* Malformed deployment metadata is never eligible. */ }
    const item = stored(row);
    const extension = db.prepare('SELECT e.id,CAST(e.name AS BLOB) AS name FROM extensions e JOIN extension_revision_links l ON l.extension_id=e.id AND l.owner_id=e.owner_id WHERE l.owner_id=? AND l.revision_id=?').get(row.owner_id, row.id);
    return { id: row.id, extensionId: extension?.id ?? null, extensionName: extension ? Buffer.from(extension.name).toString('utf8') : null, templateId: row.template_id, kind: row.template_id === 'authored' ? 'authored' : 'prepared',
      label: item?.label ?? 'Unavailable saved change', pins, provenance: row.provenance,
      suiteDigest: item?.pins.suiteDigest ?? null, ruleDescription: description(row, item),
      ...(item?.sourceBundle?.review?.rules?.length && { rules: item.sourceBundle.review.rules }) };
  }
  const discussionOf = (owner, extensionId, order) => db.prepare(`SELECT * FROM authoring_conversations
    WHERE owner_id=? AND json_extract(state,'$.targetKey')=? ORDER BY ${order} LIMIT 1`).get(owner, `PERSONAL:${extensionId}`);
  function firstRequest(owner, extensionId) {
    const row = discussionOf(owner, extensionId, 'created_at,rowid');
    const text = row && db.prepare(`SELECT json_extract(payload,'$.text') AS text FROM authoring_messages
      WHERE owner_id=? AND conversation_id=? AND json_extract(payload,'$.role')='user' ORDER BY sequence LIMIT 1`).get(owner, row.id)?.text?.trim();
    return text ? Array.from(text).slice(0, 160).join('') : undefined;
  }
  const wasActivated = (owner, id) => !!db.prepare("SELECT 1 FROM extension_history WHERE owner_id=? AND revision_id=? AND operation='activate' LIMIT 1").get(owner, id);
  function reviewNames(owner) {
    const rows = db.prepare(`SELECT id,CAST(name AS BLOB) AS name FROM extensions
      WHERE owner_id=? AND hook_id='PersonalReview' AND deleted_at IS NULL ORDER BY created_at,id`).all(owner)
      .map(({ id, name }) => ({ id, name: Buffer.from(name).toString('utf8') }));
    const counts = new Map(), suffixes = new Map();
    const key = name => name.trim().normalize('NFC').toLowerCase();
    for (const { name } of rows) counts.set(key(name), (counts.get(key(name)) ?? 0) + 1);
    const used = new Set(counts.keys());
    return new Map(rows.map(({ id, name }) => {
      const group = key(name);
      if (counts.get(group) === 1) return [id, name];
      let number = suffixes.get(group) ?? 0, label;
      do { label = `${name} (${++number})`; } while (used.has(key(label)));
      suffixes.set(group, number);
      used.add(key(label));
      return [id, label];
    }));
  }
  function displayName(owner, extensionId, name) {
    if (isReview(owner, extensionId)) return reviewNames(owner).get(extensionId);
    if (name.trim() && name !== UNNAMED) return name;
    // Name unnamed work by what its rule does: the one in use, or else the saved draft. Before there is a rule, show the request as a request.
    const saved = db.prepare(`SELECT coalesce((SELECT r.revision_id FROM personal_review_selections r WHERE r.owner_id=e.owner_id AND r.extension_id=e.id),
      (SELECT s.revision_id FROM extension_selections s JOIN extension_revision_links l
      ON l.owner_id=s.owner_id AND l.revision_id=s.revision_id WHERE s.owner_id=e.owner_id AND l.extension_id=e.id LIMIT 1),e.draft_revision_id) id
      FROM extensions e WHERE e.owner_id=? AND e.id=?`).get(owner, extensionId)?.id;
    const rule = saved && ruleName(stored(revision(owner, saved, extensionId))?.sourceBundle?.review?.rules);
    if (rule) return rule;
    const text = firstRequest(owner, extensionId)?.replace(/\s+/g, ' ');
    if (!text) return 'New customization';
    return `Request: ${text.length <= 60 ? text : `${text.slice(0, 60).replace(/\s+\S*$/, '')}…`}`;
  }
  function draft(owner, extensionId, terminal = false) {
    if (typeof extensionId !== 'string' || !extensionId) throw notFound();
    // BLOB reads preserve embedded NUL in legacy names; SQLite TEXT readback truncates it.
    const state = db.prepare('SELECT *,CAST(name AS BLOB) AS name_bytes,draft_revision_id AS draft_id FROM extensions WHERE owner_id=? AND id=?').get(owner, extensionId);
    if (!state) throw notFound();
    if (state.deleted_at !== null) { if (terminal) deleted(); throw notFound(); }
    return { ...state, name: Buffer.from(state.name_bytes).toString('utf8') };
  }
  function taskItem(owner, extensionId) {
    const item = draft(owner, extensionId);
    if (item.hook_id !== null && !TASK_HOOKS.includes(item.hook_id)) return false;
    if (item.draft_id) {
      try {
        const pins = JSON.parse(revision(owner, item.draft_id, extensionId).identity);
        if (pins.format === SHARED_MANIFEST && item.hook_id === sharedHook(pins)
            || isTaskBundle(pins.format) && item.hook_id === primaryHook(pins)
            || pins.format === PREPARED_MINI_APP && item.hook_id === preparedPrimary(pins)) return true;
        if (pins.hook === item.hook_id && pins.definitionId === TASK_DEFINITION && ['keir-dcm/2', 'keir-dcm/3', 'keir-dcm/4'].includes(pins.modelRef?.format)) return true;
      } catch { /* The original conversation can still identify a repairable current draft. */ }
    }
    return !!db.prepare(`SELECT 1 FROM extension_conversation_links l JOIN authoring_conversations c ON c.id=l.conversation_id AND c.owner_id=l.owner_id
      WHERE l.owner_id=? AND l.extension_id=? AND l.purpose='CREATE'
        AND CASE WHEN json_valid(c.state) THEN json_extract(c.state,'$.definitionId') END = ?`).get(owner, extensionId, TASK_DEFINITION);
  }
  const requireTask = (owner, extensionId) => { if (!taskItem(owner, extensionId)) retired(); };
  const isReview = (owner, extensionId) => typeof extensionId === 'string' && !!db.prepare('SELECT 1 FROM extensions WHERE owner_id=? AND id=? AND hook_id=? AND deleted_at IS NULL')
    .get(owner, extensionId, PERSONAL_REVIEW);
  function selection(owner, hookId = TASK_HOOK, extensionId) {
    const state = hookId === PERSONAL_REVIEW
      ? isReview(owner, extensionId) && db.prepare('SELECT * FROM personal_review_selections WHERE owner_id=? AND extension_id=?').get(owner, extensionId)
      : db.prepare('SELECT * FROM extension_selections WHERE owner_id=? AND hook_id=?').get(owner, hookId);
    if (!state) throw notFound();
    return state;
  }
  function liveReviewProof(owner, row, item, selected) {
    if (!item?.miniApp?.bindings[PERSONAL_REVIEW]
        || !api.semanticsCurrent(item.miniApp.manifest.subject, item.sourceBundle)) return false;
    try {
      const approvedId = JSON.parse(selected.binding_pins)?.approvedEvidenceId;
      const proof = evidence(owner, approvedId, item.miniApp.manifest.subject);
      return selected.binding_pins === json(preparedPersonalPins(item.miniApp, PERSONAL_REVIEW, proof.id))
        && !!db.prepare('SELECT 1 FROM extension_approvals WHERE owner_id=? AND revision_id=? AND evidence_id=?').get(owner, row.id, proof.id)
        && approved(row, proof);
    } catch { return false; }
  }
  function cases(row, item = stored(row)) {
    if (!item?.suite) return [];
    return JSON.parse(item.suite).map(text => {
      const value = JSON.parse(text);
      return { id: value.id, label: value.id, expected: taskEffectExpected(value), bytes: Buffer.from(text) };
    });
  }
  function suiteIdentity(row) {
    return digest(json({ ...taskEffectVersions(definition(row)), simulator: row.identity, cases: cases(row).map(item => ({ id: item.id, digest: digest(item.bytes) })) }));
  }
  function evidence(owner, id, extensionId) {
    const row = db.prepare('SELECT * FROM extension_evidence WHERE owner_id=? AND id=?').get(owner, id);
    if (!row) throw notFound();
    if (extensionId !== undefined) revision(owner, row.revision_id, extensionId);
    return row;
  }
  const latestEvidence = row => db.prepare('SELECT * FROM extension_evidence WHERE owner_id=? AND revision_id=? ORDER BY rowid DESC LIMIT 1').get(row.owner_id, row.id);
  function sharedEvidenceStatus(row, proof, exactBinding) {
    try {
      const manifest = JSON.parse(row.identity);
      if (manifest.format === PREPARED_MINI_APP) {
        const miniApp = stored(row)?.miniApp;
        const report = proof?.owner_id === row.owner_id && proof.revision_id === row.id && proof.identity === row.identity
          && proof.suite_identity === manifest.caseDigest && JSON.parse(proof.payload);
        const passed = proof?.passed === 1 && report?.passed === true && !!miniApp && miniAppReportMatches(miniApp, report);
        if (passed && miniApp.bindings[PERSONAL_REVIEW]) {
          // Exact admission results can be cached, but runtime eligibility belongs to this read.
          try { verifyRuntimePackage(); }
          catch { return { passed, eligible: false }; }
        }
        return { passed, eligible: passed && miniAppEligible(miniApp, report) };
      }
      if (isTaskBundle(manifest.format)) {
        const bundle = exactBinding?.bindings ? exactBinding : stored(row)?.bundle;
        const report = proof?.owner_id === row.owner_id && proof.revision_id === row.id && proof.identity === row.identity
          && proof.suite_identity === manifest.caseDigest && JSON.parse(proof.payload);
        return { passed: !!report && proof.passed === 1 && report.passed === true,
          eligible: !!report && proof.passed === 1 && !!bundle && verifiedBundleProof(bundle, row.id, proof.payload) };
      }
      if (manifest.format !== SHARED_MANIFEST) return null;
      const binding = exactBinding ?? sharedBinding(row);
      const report = proof?.owner_id === row.owner_id && proof.revision_id === row.id && proof.identity === row.identity
        && proof.suite_identity === binding.manifest.caseDigest && proof.passed === 1 && JSON.parse(proof.payload);
      const passed = completionReportMatches(binding, row.id, report);
      return { passed: !!passed, eligible: !!passed && completionProofMatches(binding, row.id, report) };
    } catch { return { passed: false, eligible: false }; }
  }
  function passing(row, proof, exactBinding) {
    try {
      const status = sharedEvidenceStatus(row, proof, exactBinding);
      if (status) return status.eligible;
      return taskEffectProofMatches(row, content(row), proof, definition(row));
    }
    catch { return false; }
  }
  function outdatedTagExamples(row) {
    const item = stored(row);
    return item && !item.binding && !item.legacy && item.pins.hook === BEFORE_CREATE
      ? noncanonicalTagScenarios(item.suite, definition(row)) : [];
  }
  function eligible(row) {
    if (!row) return false;
    if (!db.prepare('SELECT 1 FROM extensions e JOIN extension_revision_links l ON l.extension_id=e.id AND l.owner_id=e.owner_id WHERE l.owner_id=? AND l.revision_id=? AND e.deleted_at IS NULL').get(row.owner_id, row.id)) return false;
    if (!valid(row)) return false;
    if (row.provenance === 'operator') return !!db.prepare("SELECT 1 FROM extension_history WHERE owner_id=? AND revision_id=? AND operation='operator'").get(row.owner_id, row.id);
    const approval = db.prepare('SELECT * FROM extension_approvals WHERE owner_id=? AND revision_id=?').get(row.owner_id, row.id);
    return !!approval && passing(row, evidence(row.owner_id, approval.evidence_id));
  }
  function approved(row, proof) {
    if (!row) return false;
    if (proof === undefined) {
      const approval = db.prepare('SELECT evidence_id FROM extension_approvals WHERE owner_id=? AND revision_id=?').get(row.owner_id, row.id);
      proof = approval && evidence(row.owner_id, approval.evidence_id);
    }
    return !!proof && passing(row, proof) && !outdatedTagExamples(row).length;
  }
  function currentDraft(owner, input) {
    const state = draft(owner, input.extensionId);
    if (state.hook_id !== PERSONAL_REVIEW) requireTask(owner, input.extensionId);
    if (state.draft_id !== input.revisionId || state.draft_version !== input.draftVersion) conflict();
    const row = revision(owner, input.revisionId, input.extensionId);
    if (!valid(row)) conflict();
    return row;
  }
  function commit(owner, extensionId, authorize, action, taskOnly = true) {
    return transaction(db, () => { authorize(); const state = draft(owner, extensionId); if (taskOnly && state.hook_id !== PERSONAL_REVIEW) requireTask(owner, extensionId); const result = action(); authorize(); return result; });
  }
  function change(owner, generation, row, operation, hookId = TASK_HOOK, expectedEvidenceId, recordHistory = true, extensionId) {
    const selected = selection(owner, hookId, extensionId), outgoing = selected.revision_id;
    if (outgoing && isTaskBundle(JSON.parse(revision(owner, outgoing).identity).format)
        || row && isTaskBundle(JSON.parse(row.identity).format)) conflict();
    if (selected.generation !== generation || selected.generation === Number.MAX_SAFE_INTEGER) conflict();
    const item = row && stored(row);
    if (row && (!eligible(row) || outdatedTagExamples(row).length || !(item.miniApp ? item.miniApp.bindings[hookId] : item.pins.hook === hookId))) conflict();
    let pins = null;
    if (row) {
      const approved = db.prepare('SELECT evidence_id FROM extension_approvals WHERE owner_id=? AND revision_id=?').get(owner, row.id);
      const approvedEvidenceId = approved?.evidence_id ?? null;
      if (operation === 'activate' && expectedEvidenceId !== approvedEvidenceId) conflict();
      pins = json(item.miniApp ? preparedPersonalPins(item.miniApp, hookId, approvedEvidenceId) : { ...item.pins, approvedEvidenceId });
    }
    const update = hookId === PERSONAL_REVIEW
      ? db.prepare('UPDATE personal_review_selections SET revision_id=?,generation=generation+1,binding_pins=? WHERE owner_id=? AND extension_id=? AND generation=?')
      : db.prepare('UPDATE extension_selections SET revision_id=?,generation=generation+1,binding_pins=? WHERE owner_id=? AND hook_id=? AND generation=?');
    if (update.run(row?.id ?? null, pins, owner, hookId === PERSONAL_REVIEW ? extensionId : hookId, generation).changes !== 1) conflict();
    if (recordHistory) db.prepare('INSERT INTO extension_history(owner_id,revision_id,generation,operation) VALUES (?,?,?,?)')
      .run(owner, row?.id ?? outgoing, generation + 1, operation);
  }
  function personalDecisionReceipt(owner, extensionId, revisionId, evidenceId, hook) {
    const generation = selection(owner, hook, extensionId).generation;
    const event = db.prepare(`SELECT id FROM extension_history WHERE owner_id=? AND revision_id=? AND generation=?
      AND operation='activate' ORDER BY id DESC LIMIT 1`).get(owner, revisionId, generation);
    if (!event) conflict();
    return { generation, approval: { revisionId, evidenceId }, activationId: event.id };
  }
  function exactPreparedSelection(owner, extensionId, base) {
    const bases = Object.hasOwn(base, 'generation') ? { [BEFORE_CREATE]: base } : base;
    const hooks = Object.keys(bases).sort();
    if (isReview(owner, extensionId)
      ? hooks.length !== 1 || hooks[0] !== PERSONAL_REVIEW
      : !hooks.length || hooks.some(hook => !TASK_HOOKS.includes(hook))) conflict();
    for (const hook of hooks) {
      const current = api.preparedSelection(owner, hook, extensionId);
      if (json(current) !== json(bases[hook])) conflict();
      if (current.revisionId !== null) {
        const outgoing = JSON.parse(revision(owner, current.revisionId, extensionId).identity);
        if (isTaskBundle(outgoing.format) || outgoing.format === PREPARED_MINI_APP && json(Object.keys(outgoing.hooks).sort()) !== json(hooks)
            || hooks.length > 1 && hooks.some(other => bases[other].revisionId !== current.revisionId)) conflict();
      }
    }
    return bases;
  }
  // Turning a stopped version on again needs proof for every task event it uses. Its own activate and Turn off pairs, recorded for the
  // primary event, must account for every change of each event since this version was made. Any other change breaks the count.
  function stoppedSelection(owner, row, item = stored(row)) {
    const base = item?.miniApp && item.sourceBundle.selectionBase;
    if (!base || item.pins.hook === PERSONAL_REVIEW) return null;
    const bases = Object.hasOwn(base, 'generation') ? { [BEFORE_CREATE]: base } : base;
    const steps = db.prepare("SELECT generation,operation FROM extension_history WHERE owner_id=? AND revision_id=? AND operation<>'draft-superseded' ORDER BY generation")
      .all(owner, row.id);
    if (!steps.length || steps.length % 2 || steps.some(({ generation, operation }, index) =>
      operation !== (index % 2 ? 'disable' : 'activate') || generation !== bases[item.pins.hook].generation + index + 1)) return null;
    const current = Object.fromEntries(Object.keys(bases).map(hook => [hook, api.preparedSelection(owner, hook)]));
    return Object.entries(current).every(([hook, { revisionId, generation }]) =>
      revisionId === null && generation === bases[hook].generation + steps.length) ? current : null;
  }
  function switchBundle(owner, row, generations, evidenceId) {
    const item = stored(row), bundle = item?.bundle, proof = evidence(owner, evidenceId);
    if (!bundle || latestEvidence(row)?.id !== evidenceId || !passing(row, proof, bundle)
        || !db.prepare('SELECT 1 FROM extension_approvals WHERE owner_id=? AND revision_id=? AND evidence_id=?').get(owner, row.id, evidenceId)) conflict();
    const hooks = presentHooks(bundle.manifest), selected = hooks.map(hook => selection(owner, hook));
    if (api.bundleOccupied(owner, bundle.manifest, row.id)
        || !generations || json(Object.keys(generations).sort()) !== json([...hooks].sort())
        || selected.some(s => s.generation !== generations?.[s.hook_id] || s.generation === Number.MAX_SAFE_INTEGER)) conflict();
    for (const s of selected) {
      if (db.prepare('UPDATE extension_selections SET revision_id=?,generation=generation+1,binding_pins=? WHERE owner_id=? AND hook_id=? AND generation=?')
        .run(row.id, json(bundlePins(bundle, s.hook_id, evidenceId)), owner, s.hook_id, s.generation).changes !== 1) conflict();
    }
    db.prepare('INSERT INTO extension_history(owner_id,revision_id,generation,operation) VALUES (?,?,?,?)')
      .run(owner, row.id, selected.find(s => s.hook_id === primaryHook(bundle.manifest)).generation + 1, 'activate');
  }
  function saveAuthored(owner, extensionId, value, definition = host, manifest) {
    const id = randomUUID(), identity = json(manifest ?? authoredPins(value, definition));
    db.prepare('INSERT INTO extension_revisions VALUES (?,?,?,?,?)').run(id, owner, 'authored', identity, 'customer');
    db.prepare('INSERT INTO extension_authored VALUES (?,?,?,?,?,?)').run(id, owner, value.label, value.source, value.artifact, value.suite);
    saveHead(owner, extensionId, id, definition.pins.hook, manifest?.format === COMPOSED_MANIFEST);
    return id;
  }
  function saveHead(owner, extensionId, revisionId, hookId, composed = false) {
    const state = draft(owner, extensionId);
    if ((state.hook_id === PERSONAL_REVIEW) !== (hookId === PERSONAL_REVIEW)) conflict();
    if (state.hook_id !== null && state.hook_id !== hookId && (!composed || db.prepare(`SELECT 1
      FROM extension_selections s JOIN extension_revision_links l ON l.owner_id=s.owner_id AND l.revision_id=s.revision_id
      WHERE s.owner_id=? AND l.extension_id=?`).get(owner, extensionId))) conflict();
    db.prepare('INSERT INTO extension_revision_links VALUES (?,?,?)').run(revisionId, owner, extensionId);
    const result = db.prepare('UPDATE extensions SET draft_revision_id=?,draft_version=draft_version+1,hook_id=? WHERE owner_id=? AND id=? AND draft_version=?').run(revisionId, hookId, owner, extensionId, state.draft_version);
    if (result.changes !== 1) conflict();
  }
  function ownerView(owner) {
    const row = db.prepare('SELECT id,name FROM users WHERE id=?').get(owner);
    if (!row) throw notFound();
    return row;
  }
  function requestExcerpt(owner, extensionId) {
    const rows = db.prepare(`SELECT c.id,c.creation_operation_id,e.creation_operation_id AS item_operation_id
      FROM extensions e JOIN extension_conversation_links l ON l.extension_id=e.id AND l.owner_id=e.owner_id
      JOIN authoring_conversations c ON c.id=l.conversation_id AND c.owner_id=l.owner_id
      WHERE e.owner_id=? AND e.id=? AND l.purpose='CREATE' LIMIT 2`).all(owner, extensionId);
    if (rows.length !== 1 || !rows[0].item_operation_id || rows[0].creation_operation_id !== rows[0].item_operation_id) return;
    try {
      const messages = db.prepare('SELECT message_id,CAST(payload AS BLOB) AS payload FROM authoring_messages WHERE owner_id=? AND conversation_id=? ORDER BY sequence').iterate(owner, rows[0].id);
      let first;
      for (const row of messages) {
        const message = JSON.parse(Buffer.from(row.payload).toString('utf8'));
        if (message?.role === 'user') { first = message.id === row.message_id ? message : null; break; }
      }
      if (first?.id === rows[0].item_operation_id && typeof first.text === 'string' && first.text.isWellFormed() && first.text.trim())
        return Array.from(first.text.trim()).slice(0, 160).join('');
    } catch { /* Missing or uncertain original intent has no excerpt. */ }
  }
  function selectionView(owner, hookId = TASK_HOOK, extensionId) {
    const active = selection(owner, hookId, extensionId), row = active.revision_id ? revision(owner, active.revision_id, hookId === PERSONAL_REVIEW ? extensionId : undefined) : null;
    let approvedEvidenceId = null;
    try {
      const id = JSON.parse(active.binding_pins)?.approvedEvidenceId, proof = id && evidence(owner, id);
      if (row && proof && passing(row, proof)) approvedEvidenceId = proof.id;
    } catch { /* Missing captured proof never borrows a later approval. */ }
    const available = !!row && (hookId === PERSONAL_REVIEW ? liveReviewProof(owner, row, stored(row), active)
      : eligible(row) && (row.provenance === 'operator' || approvedEvidenceId !== null));
    return { generation: active.generation, revision: view(row), eligible: available,
      approvedEvidenceId: hookId === PERSONAL_REVIEW && !available ? null : approvedEvidenceId };
  }
  function choices() { return []; }
  const pageRows = 20, pageBytes = 262144;
  const invalidCursor = () => { throw new AppError(400, 'Use a valid history cursor for this owner and item.'); };
  function cursor(kind, owner, extensionId, row) {
    return Buffer.from(json([kind, owner, extensionId ?? null, row.at, row.id])).toString('base64url');
  }
  function readCursor(before, kind, owner, extensionId) {
    if (before === undefined) return null;
    try {
      if (typeof before !== 'string' || before.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(before)) invalidCursor();
      const bytes = Buffer.from(before, 'base64url'), value = JSON.parse(bytes.toString('utf8'));
      if (bytes.toString('base64url') !== before || !Array.isArray(value) || value.length !== 5
          || value[0] !== kind || value[1] !== owner || value[2] !== (extensionId ?? null)
          || !Number.isSafeInteger(value[3]) || value[3] < 0 || typeof value[4] !== 'string' || !value[4]) invalidCursor();
      return { at: value[3], id: value[4] };
    } catch { invalidCursor(); }
  }
  function boundedPage(candidates, project, nextCursor, base = {}, field = 'rows') {
    const rows = [];
    for (const [index, row] of candidates.entries()) {
      if (rows.length === pageRows) break;
      const value = project(row), next = index < candidates.length - 1 ? nextCursor(row) : null;
      if (Buffer.byteLength(json({ ...base, [field]: [...rows, value], next })) > pageBytes) {
        if (!rows.length) throw new AppError(413, 'This history entry exceeds the response limit.');
        break;
      }
      rows.push(value);
    }
    const more = candidates.length > rows.length;
    const result = { ...base, [field]: rows, next: more && rows.length ? nextCursor(candidates[rows.length - 1]) : null };
    if (Buffer.byteLength(json(result)) > pageBytes) throw new AppError(413, 'This history response exceeds the host limit.');
    return result;
  }
  function revisionRows(owner, extensionId, before, restore = false) {
    draft(owner, extensionId);
    const kind = restore ? 'restore' : 'revisions', anchor = readCursor(before, kind, owner, extensionId);
    const linked = 'FROM extension_revisions r JOIN extension_revision_links l ON l.revision_id=r.id AND l.owner_id=r.owner_id WHERE r.owner_id=? AND l.extension_id=?';
    const history = restore ? " AND EXISTS(SELECT 1 FROM extension_history h WHERE h.owner_id=r.owner_id AND h.revision_id=r.id AND h.operation IN ('operator','activate','rollback'))" : '';
    if (anchor && !db.prepare(`SELECT 1 ${linked}${history} AND r.rowid=? AND r.id=?`).get(owner, extensionId, anchor.at, anchor.id)) invalidCursor();
    const rows = [], statement = db.prepare(`SELECT r.*,r.rowid AS at ${linked}${history} AND r.rowid<? ORDER BY r.rowid DESC`);
    for (const row of statement.iterate(owner, extensionId, anchor?.at ?? Number.MAX_SAFE_INTEGER)) {
      if (!restore || eligible(row) && !outdatedTagExamples(row).length) rows.push(row);
      if (rows.length > pageRows) break;
    }
    return boundedPage(rows, view, row => cursor(kind, owner, extensionId, row));
  }
  function creation(owner, operationId, hash) {
    const row = db.prepare('SELECT id,creation_hash FROM extensions WHERE owner_id=? AND creation_operation_id=?').get(owner, operationId);
    if (row && row.creation_hash !== hash) conflict();
    if (row) draft(owner, row.id, true);
    return row;
  }
  function creationInput(operationId, hash, name) {
    if (typeof operationId !== 'string' || !operationId || operationId.length > 128
        || typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash)) throw new AppError(400, 'Use a valid creation operation.');
    if (typeof name !== 'string' || !name.trim() || Array.from(name).length > 80) throw new AppError(400, 'Use a name of 1–80 characters.');
  }
  async function compileValue(input, authorize, signal, internalHost) {
    if (typeof input.source !== 'string' || !input.source.length || Buffer.byteLength(input.source) > 65536
        || Buffer.from(input.source).toString('utf8') !== input.source) throw new AppError(400, 'Source must be 1–65,536 valid UTF-8 bytes.');
    const label = input.label ?? 'Authored extension';
    if (typeof label !== 'string' || !label.trim() || label.length > 80) throw new AppError(400, 'Use a label of 1–80 characters.');
    let chosenHost;
    try { chosenHost = internalHost ?? (hosts.has(input.hookId) ? authoringDefinition(input.hookId, input.modelDigest) : null); }
    catch { throw new AppError(400, 'Choose a discovered authoring model.'); }
    if (!compiler || !chosenHost) throw new AppError(503, 'Source compilation is unavailable. Native tasks and saved extensions still work.');
    let result;
    try { result = await compiler.compile(Buffer.from(input.source), { definition: chosenHost, signal }); }
    catch (error) {
      const messages = { 413: 'Compiler input or output exceeds the host limit.', 429: 'Compilation is busy. Try again after the current preparation settles.',
        499: 'Preparation stopped. Check saved state before trying again.', 503: 'Source compilation is unavailable. Native tasks and saved extensions still work.',
        504: 'Compilation exceeded its time limit. Check saved state before trying again.' };
      const status = Object.hasOwn(messages, error?.status) ? error.status : 503;
      throw new AppError(status, messages[status]);
    }
    authorize(); abort(signal);
    if (!result.artifact) {
      const error = new AppError(422, 'The source did not compile. Check the reported fields before trying again.');
      error.diagnostics = result.diagnostics; throw error;
    }
    const value = { label: label.trim(), source: Buffer.from(input.source), artifact: Buffer.from(result.artifact), suite: null };
    try { admitArtifact(value.artifact, chosenHost); if (!internalHost) authoredPins(value, chosenHost); } catch { throw new AppError(422, 'The compiled program does not match the host contract.'); }
    return { value, chosenHost };
  }
  function checkScenarios(artifact, host, rawCases) {
    try { preflightTaskEffectScenarios(artifact, host, rawCases); }
    catch (cause) {
      const duplicate = cause?.code === 'DUPLICATE_SCENARIO_ID';
      const noncanonical = cause?.code === 'NONCANONICAL_SCENARIO_TAGS';
      const error = new AppError(400, duplicate ? 'Scenario IDs must be unique.' : noncanonical
        ? 'Use distinct tags as Daymark saves them: lowercase, with no surrounding spaces.' : 'A scenario is invalid for the task workflow contract.');
      error.diagnostics = [{ code: duplicate || noncanonical ? cause.code : 'INVALID_SCENARIO',
        path: Number.isInteger(cause?.caseIndex) ? `/cases/${cause.caseIndex}` : '/cases' }];
      throw error;
    }
  }
  const reviewVersion = (owner, extensionId, id) => db.prepare(`SELECT count(*) AS version FROM extension_revision_links
    WHERE owner_id=? AND extension_id=? AND rowid<=(SELECT rowid FROM extension_revision_links WHERE owner_id=? AND revision_id=?)`)
    .get(owner, extensionId, owner, id).version;
  const api = {
    isReview,
    reviewViews(owner) {
      return [...reviewNames(owner)].map(([id, name]) => ({
        id, name, live: selectionView(owner, PERSONAL_REVIEW, id).eligible,
      }));
    },
    reviewVersions(owner, extensionId) {
      const state = draft(owner, extensionId), selected = selection(owner, PERSONAL_REVIEW, extensionId), versions = [];
      if (selected.revision_id) {
        const live = revision(owner, selected.revision_id, extensionId);
        const version = live.id === state.draft_id ? state.draft_version : reviewVersion(owner, extensionId, live.id);
        if (liveReviewProof(owner, live, stored(live), selected)) versions.push({ id: live.id, kind: 'live', version });
      }
      if (state.draft_id && state.draft_id !== selected.revision_id) {
        const row = revision(owner, state.draft_id, extensionId);
        if (passing(row, latestEvidence(row))) versions.push({ id: row.id, kind: 'draft', version: state.draft_version, approved: approved(row) });
      }
      return { extensionId, versions };
    },
    personalReviewRevision(owner, extensionId, id) {
      const state = draft(owner, extensionId), selected = selection(owner, PERSONAL_REVIEW, extensionId);
      if (id !== state.draft_id && id !== selected.revision_id) throw notFound();
      const row = revision(owner, id, extensionId), item = stored(row);
      const isLive = id === selected.revision_id, proof = isLive ? null : latestEvidence(row);
      const checked = isLive ? liveReviewProof(owner, row, item, selected)
        : item?.miniApp?.view && api.semanticsCurrent(extensionId, item.sourceBundle) && passing(row, proof);
      if (!checked)
        throw new AppError(503, 'The exact review is unavailable.');
      const { params, configDigest } = item.miniApp;
      if (params !== undefined && unavailableReviewProject(db, owner, item.sourceBundle.programs, item.sourceBundle.cases, params))
        throw new AppError(503, 'A Personal project used by this task view is unavailable.');
       return { artifactBytes: item.artifactBytes, sections: item.miniApp.view.sections, model: item.binding.host.dcmBytes,
         ...(item.miniApp.view.collection && { view: item.miniApp.view }),
         params, configDigest, readPin: isLive ? json({ generation: selected.generation, pins: selected.binding_pins })
          : json({ draftVersion: state.draft_version, evidenceId: proof.id }) };
    },
    personalReviewPair(owner, extensionId, liveId, draftId) {
      const state = draft(owner, extensionId), selected = selection(owner, PERSONAL_REVIEW, extensionId);
      if (selected.revision_id !== liveId || state.draft_id !== draftId || liveId === draftId) throw notFound();
      return { live: api.personalReviewRevision(owner, extensionId, liveId), draft: api.personalReviewRevision(owner, extensionId, draftId),
        generation: selected.generation, selectionPins: selected.binding_pins, draftVersion: state.draft_version };
    },
    reviewSettingsBase(owner, extensionId) {
      const state = draft(owner, extensionId);
      const active = selection(owner, PERSONAL_REVIEW, extensionId);
      return { draftVersion: state.draft_version, generation: active.generation };
    },
    reviewSettings(owner, extensionId, requestedRevision) {
      const active = selection(owner, PERSONAL_REVIEW, extensionId);
      const state = draft(owner, extensionId);
      if (!state.draft_id) return null;
      const id = requestedRevision ?? state.draft_id;
      if (id !== state.draft_id && id !== active.revision_id) throw notFound();
      const row = revision(owner, id, extensionId), item = stored(row);
      const latest = latestEvidence(row);
      const checked = id === active.revision_id ? liveReviewProof(owner, row, item, active) : passing(row, latest);
      if (item?.miniApp?.configDigest === undefined || !checked || !usesReviewSettings(item.artifactBytes)) return null;
      const prior = db.prepare(`SELECT revision_id AS id FROM extension_history WHERE owner_id=? AND revision_id<>?
        AND operation IN ('activate','rollback') AND revision_id IN (SELECT revision_id FROM extension_revision_links
          WHERE owner_id=? AND extension_id=?) ORDER BY rowid DESC LIMIT 1`)
        .get(owner, active.revision_id ?? '', owner, extensionId);
      const priorRow = prior && revision(owner, prior.id, extensionId), priorSource = priorRow && stored(priorRow)?.sourceBundle;
      const { excludedProjects, ...criteria } = item.miniApp.params;
      const priorProjects = priorSource?.params?.excludedProjects ?? null;
      const projects = reviewSettingsProjects(db, owner, excludedProjects);
      const priorLabels = priorProjects && reviewProjectPresentation(db, owner, priorSource).labels;
      const restore = priorSource ? {
        revisionId: prior.id, version: reviewVersion(owner, extensionId, prior.id),
        excludedProjects: priorProjects?.map(id => priorLabels[id]) ?? null,
        available: approved(priorRow) && api.semanticsCurrent(extensionId, priorSource)
          && !unavailableReviewProject(db, owner, priorSource.programs, priorSource.cases, priorSource.params),
      } : null;
      return { revisionId: row.id, draftVersion: state.draft_version, generation: active.generation,
        version: row.id === state.draft_id ? state.draft_version : reviewVersion(owner, extensionId, row.id),
        isLive: row.id === active.revision_id, evidenceId: latest?.id, editable: canForkReviewSettings(item.sourceBundle),
         canActivate: row.id !== active.revision_id && currentReviewSettings(item.sourceBundle) && completeDraftExamples(item)
          && api.semanticsCurrent(extensionId, item.sourceBundle)
          && !unavailableReviewProject(db, owner, item.sourceBundle.programs, item.sourceBundle.cases, item.sourceBundle.params)
          && json(item.sourceBundle.selectionBase?.[PERSONAL_REVIEW]) === json(api.preparedSelection(owner, PERSONAL_REVIEW, extensionId)),
         excludedProjects, projects, restore, ...(item.miniApp.ranked && { criteria,
           rankDirection: item.sourceBundle.view.collection.order.find(({ field }) => field === 'clientRank').direction }) };
    },
    async prepareReviewSettings(owner, extensionId, input, authorize, signal) {
      const { revisionId, draftVersion, generation, excludedProjects, expectations, criteria } = input ?? {};
      if (!input || Object.keys(input).length !== 4 + Number(Object.hasOwn(input, 'criteria')) + Number(expectations !== undefined)
          || typeof revisionId !== 'string' || !Number.isSafeInteger(draftVersion) || !Number.isSafeInteger(generation)
          || !Array.isArray(excludedProjects) || excludedProjects.length > 8 || excludedProjects.some(id => typeof id !== 'string')
          || new Set(excludedProjects).size !== excludedProjects.length
          || expectations !== undefined && (!Array.isArray(expectations) || expectations.length > 128
            || expectations.some(value => !value || Object.keys(value).length !== 3 || typeof value.caseId !== 'string'
              || typeof value.step !== 'string')))
        throw new AppError(400, 'Send the exact view and up to eight Personal projects.');
      const settings = api.reviewSettings(owner, extensionId, revisionId);
      if (!settings || settings.draftVersion !== draftVersion || settings.generation !== generation) conflict();
      const item = stored(revision(owner, revisionId, extensionId));
      if (!canForkReviewSettings(item.sourceBundle)) conflict();
      const ranked = !!item.miniApp.ranked;
       if (ranked && Array.isArray(criteria?.terms) && criteria.terms.length <= 8) {
         const index = criteria.terms.findIndex(term => !validRankingSettings({ ...criteria, terms: [term] }));
         if (index >= 0) throw new AppError(400, `Check search term ${index + 1}. Use a nonblank term within 256 bytes and one word in whole-word mode.`);
       }
       if (ranked ? !validRankingSettings(criteria) : Object.hasOwn(input, 'criteria'))
        throw new AppError(400, 'Use up to eight nonblank search terms. In whole-word mode, enter one word per term.');
      if (expectations?.some(value => !validPersonalReviewResult(value.facts, ranked)))
        throw new AppError(400, 'Choose a valid expected result for each example.');
      const params = { excludedProjects, ...(ranked && criteria) };
      const criteriaChanged = ranked && json(criteria) !== json(settings.criteria);
      const original = item.sourceBundle, { programs, view } = original;
      const added = excludedProjects.filter(id => !settings.excludedProjects.includes(id));
      const removed = settings.excludedProjects.filter(id => !excludedProjects.includes(id));
      if (!added.length && !removed.length && !criteriaChanged) throw new AppError(400, 'Change the view settings first.');
      const selectionBase = api.preparedSelections(owner, extensionId);
      const fence = () => {
        authorize(); abort(signal);
        const current = api.reviewSettings(owner, extensionId, revisionId);
        if (!current || json(current) !== json(settings) || unavailableReviewProject(db, owner, programs, original.cases, params)) conflict();
      };
      fence();
      const hidden = { visible: false, sectionId: '', reason: '', ...(ranked && { clientRank: '1' }) };
      const affected = [...added, ...removed];
      const comparison = structuredClone(original.cases.filter(scenario =>
        criteriaChanged || scenario.actions.some(action => affected.includes(action.args.projectId))));
      const cases = structuredClone(original.cases), questions = [], changed = [];
      const remembered = [];
      for (const { id } of db.prepare(`SELECT r.id FROM extension_revisions r JOIN extension_revision_links l ON l.revision_id=r.id
        WHERE l.owner_id=? AND l.extension_id=? ORDER BY r.rowid DESC LIMIT 16`).all(owner, extensionId)) {
        const row = revision(owner, id, extensionId), saved = stored(row), prior = saved?.sourceBundle;
        if (prior && saved.artifactBytes?.equals(item.artifactBytes)
            && json([prior.programs, prior.view, prior.params, prior.semantics]) === json([programs, view, params, original.semantics])
            && passing(row, latestEvidence(row)))
          remembered.push(...prior.cases);
      }
      const answerKey = ({ caseId, step }) => json([caseId, step]);
      const supplied = new Map((expectations ?? []).map(answer => [answerKey(answer), answer.facts]));
      const adapt = (scenario, action, expected) => {
        const { projectId, ...task } = action.args, before = expected.facts;
        const excluded = excludedProjects.includes(projectId);
        if (!criteriaChanged && !added.includes(projectId) && !removed.includes(projectId)) return;
        let facts = hidden;
        if (!excluded) {
          const known = remembered.filter(example => example.id === scenario.id && json(example.initial) === json(scenario.initial)
            && json(example.actions) === json(scenario.actions))
            .flatMap(example => example.expected.filter(row => row.step === expected.step).map(row => row.facts));
          facts = known.length && known.every(value => json(value) === json(known[0])) ? known[0] : undefined;
          if (!facts) {
            const reasons = view.sections.flatMap(({ id }) => {
              const exact = known.filter(value => value.visible && value.sectionId === id);
              return exact.length && exact.every(value => value.reason === exact[0].reason) ? [[id, exact[0].reason]] : [];
            });
             const question = { caseId: scenario.id, step: expected.step, before, task: {
                ...task, project: settings.projects.find(project => project.id === projectId)?.name ?? task.collection?.group.label,
             }, reasons: Object.fromEntries(reasons), ...(ranked && { title: task.collection?.keys.title,
               ...(criteriaChanged && !affected.length && { suggested: before }) }) };
            questions.push(question);
            facts = supplied.get(answerKey(question));
            if (!facts) return;
            if (facts.visible && Object.hasOwn(question.reasons, facts.sectionId)
                && facts.reason !== question.reasons[facts.sectionId]) conflict();
          }
        }
        if (facts.visible && !view.sections.some(section => section.id === facts.sectionId)) conflict();
        expected.facts = facts;
         changed.push({ project: settings.projects.find(project => project.id === projectId)?.name ?? task.collection?.group.label,
           ...(ranked && { title: task.collection?.keys.title }), before, after: facts });
      };
      for (const scenario of cases) for (const expected of scenario.expected)
        adapt(scenario, scenario.actions.find(action => action.id === expected.step), expected);
      const sample = original.cases.flatMap(scenario => scenario.actions.flatMap(action => {
        const facts = scenario.expected.find(item => item.step === action.id)?.facts;
        return facts?.visible ? [{ args: action.args, facts }] : [];
      }))[0];
      for (const [index, projectId] of affected.entries()) {
        const excluding = added.includes(projectId);
        const covered = original.cases.some(example => example.actions.some(({ id, args }) => args.projectId === projectId
          && (!excluding || example.expected.some(row => row.step === id && row.facts.visible))));
        if (covered) continue;
        if (!sample || cases.length === 16) throw new AppError(422, 'Add an example for this project in Studio before changing its settings.');
        let n = index + 1;
        while (cases.some(scenario => scenario.id === `Settings${n}`)) n++;
        const project = settings.projects.find(candidate => candidate.id === projectId);
        const args = { ...sample.args, projectId };
        if (view.collection) args.collection = { ...args.collection, group: { id: projectId, label: project.name } };
        const actions = [{ id: 'Review', operation: view.collection ? personalCollectionDeclaration.operation : 'tasks.review', args }];
        const example = { id: `Settings${n}`, initial: {}, actions, expected: [{ step: 'Review', facts: excluding ? sample.facts : hidden }] };
        comparison.push(structuredClone(example));
        adapt(example, actions[0], example.expected[0]);
        cases.push(example);
      }
       if (expectations === undefined) {
         const priorFacts = ranked ? original.cases.flatMap(({ expected }) => expected.map(({ facts }) => facts)) : [];
         const rankReasons = ranked ? view.sections.flatMap(({ id }) => ['0', '1'].flatMap(clientRank => {
           const reasons = new Set(priorFacts.filter(facts => facts.visible && facts.sectionId === id
             && facts.clientRank === clientRank).map(({ reason }) => reason));
           return reasons.size === 1 ? [{ sectionId: id, clientRank, reason: [...reasons][0] }] : [];
         })) : undefined;
         return { questions, sections: view.sections, ...(ranked && { rankReasons }) };
       }
      if (questions.length !== expectations.length || supplied.size !== questions.length || questions.some(question => !supplied.has(answerKey(question))))
        throw new AppError(409, 'Confirm the expected result of each affected example first.');
      const artifacts = { [PERSONAL_REVIEW]: item.artifactBytes };
      const { review, agreement, semantics: pinnedSemantics, parameters } = original;
      if (view.collection) {
        // Project the independently fixed expected rows, before running either configuration.
        for (const scenario of [...cases, ...comparison]) {
          const rows = scenario.expected.map(({ step, facts }) => ({ step, facts, state: 'KNOWN' }));
          scenario.collectionExpected = collectionExampleFacts(view, ranked ? rankedCollectionDeclaration : personalCollectionDeclaration, scenario.actions, rows);
          if (!scenario.collectionExpected) throw new AppError(422, 'The affected collection example is invalid. Revise it in Studio.');
        }
      }
      const source = { parameters, programs, view, params, cases,
        preparation: currentReviewSettings(original) ? original.preparation : SHARED_PACKET_PIN, semantics: pinnedSemantics,
        agreement, review: { rules: review.rules, gaps: review.gaps } };
      if (Buffer.byteLength(json(cases)) > 32768) throw new AppError(422, 'The checked examples are too large.');
      let beforeWitness;
      if (comparison.length) {
        const before = readPersonalMiniApp(extensionId, { ...original, cases: comparison }, artifacts);
        // Synthetic read-only rows need fresh authority, but the full saved-proof
        // read belongs at the boundary, outside the per-case runtime deadline.
        fence();
        const report = await checkMiniApp(before, owner, authorize, signal);
        fence();
        if (!miniAppEligible(before, report)) throw new AppError(422, 'An affected example could not be verified against the earlier settings.');
        beforeWitness = { revisionId, configuration: before.configDigest, executableIdentity: report.executableIdentity,
          examples: report.cases.map(({ caseDigest, rows, invocations }) => ({ caseDigest, rows, invocations })) };
      }
      const bundle = readPersonalMiniApp(extensionId, source, artifacts);
      fence();
      return { source, bundleDigest: bundle.bundleDigest, changed, beforeWitness, assertCurrent: fence,
        artifacts: { [PERSONAL_REVIEW]: item.artifactBytes.toString('utf8') },
        base: { draftVersion, revisionId: draft(owner, extensionId).draft_id, hookSelections: selectionBase } };
    },
    restoreReview(owner, extensionId, { revisionId, draftVersion, generation }, authorize) {
      return commit(owner, extensionId, authorize, () => {
        const active = selection(owner, PERSONAL_REVIEW, extensionId);
        if (!active.revision_id || active.revision_id === revisionId || active.generation !== generation
            || draft(owner, extensionId).draft_version !== draftVersion) conflict();
        const row = revision(owner, revisionId, extensionId), item = stored(row), source = item?.sourceBundle;
        if (!source || !wasActivated(owner, revisionId) || unavailableReviewProject(db, owner, source.programs, source.cases, source.params)) conflict();
        requireCompatibleSemantics(source, semantics({ target: `PERSONAL:${extensionId}` }));
        change(owner, generation, row, 'rollback', PERSONAL_REVIEW, undefined, true, extensionId);
        return { revisionId };
      });
    },
    async editReviewSettings(owner, extensionId, input, authorize, signal) {
      const { revisionId, draftVersion, generation, excludedProjects, expectations } = input ?? {};
      if (!input || Object.keys(input).length !== (expectations === undefined ? 4 : 5)
          || typeof revisionId !== 'string' || !Number.isSafeInteger(draftVersion) || !Number.isSafeInteger(generation)
          || !Array.isArray(excludedProjects) || excludedProjects.length > 8
          || excludedProjects.some(id => typeof id !== 'string') || new Set(excludedProjects).size !== excludedProjects.length
          || expectations !== undefined && (!Array.isArray(expectations) || expectations.length > 128 || expectations.some(entry =>
            !entry || Object.keys(entry).length !== 3 || typeof entry.caseId !== 'string' || typeof entry.step !== 'string'
            || !validPersonalReviewResult(entry.facts))))
        throw new AppError(400, 'Send the saved version and up to eight distinct Personal projects.');
      if (!isReview(owner, extensionId)) throw notFound();
      const identity = { extensionId, revisionId, draftVersion };
      authorize();
      const row = currentDraft(owner, identity), item = stored(row);
      if (item?.miniApp?.configDigest === undefined || !passing(row, latestEvidence(row)) || !usesReviewSettings(item.artifactBytes)) conflict();
      if (item.miniApp.view?.collection)
        throw new AppError(409, 'Preview settings in Studio before saving changes to this collection.');
       if (!canForkReviewSettings(item.sourceBundle)) throw new AppError(409, 'Check a current draft before editing this earlier view’s settings.');
      const selectionBase = api.preparedSelections(owner, extensionId);
      if (selectionBase[PERSONAL_REVIEW].generation !== generation) conflict();
      const params = { excludedProjects };
      if (json(params) === json(item.miniApp.params)) throw new AppError(400, 'Choose a different set of excluded projects.');
       const preparation = currentReviewSettings(item.sourceBundle) ? item.sourceBundle.preparation : SHARED_PACKET_PIN;
       const initial = { ...item.sourceBundle, params, selectionBase, preparation };
      const { programs, cases, view } = initial;
      requireCompatibleSemantics(initial, semantics({ target: `PERSONAL:${extensionId}` }));
      const artifacts = { [PERSONAL_REVIEW]: item.artifactBytes };
      const fence = () => {
        authorize();
        abort(signal);
        currentDraft(owner, identity);
        exactPreparedSelection(owner, extensionId, selectionBase);
        if (unavailableReviewProject(db, owner, programs, cases, params)) conflict();
      };
      const verify = async source => {
        const bundle = readPersonalMiniApp(extensionId, source, artifacts);
        const report = await checkMiniApp(bundle, owner, fence, signal);
        if (!miniAppReportMatches(bundle, report)) conflict();
        fence();
        return { bundle, report };
      };
      fence();
      let source = initial, { bundle, report } = await verify(source);
      const changes = [], { labels } = reviewProjectPresentation(db, owner, initial);
      const visibleExamples = [];
      for (const [index, scenario] of cases.entries()) {
        for (const { step, facts } of scenario.expected) {
          const observed = report.cases[index].rows.find(result => result.step === step);
          if (observed?.state !== 'KNOWN') throw new AppError(503, 'The example result is unavailable.');
          const { args } = scenario.actions.find(action => action.id === step);
          if (facts.visible && args.status === 'OPEN') visibleExamples.push({ args, facts, nowHidden: observed.facts.visible === false });
          if (json(observed.facts) !== json(facts)) {
            const { projectId, ...task } = args;
            changes.push({ caseId: scenario.id, step, before: facts, task: {
              ...task, project: projectId === PERSONAL_REVIEW_SAMPLE_PROJECT ? 'Example project' : labels[projectId],
            } });
          }
        }
      }
      const added = excludedProjects.filter(id => !item.miniApp.params.excludedProjects.includes(id));
      const uncovered = added.filter(id => !visibleExamples.some(example => example.args.projectId === id && example.nowHidden));
      let coverage;
      if (uncovered.length) {
        const sample = visibleExamples.find(({ args }) => !uncovered.includes(args.projectId));
        const missingCoverage = () => new AppError(422, 'These exclusions need a checked example that was shown before and is hidden with the new settings. Revise the examples in Studio.');
        if (!sample || cases.length >= 16) throw missingCoverage();
        let number = 1;
        while (cases.some(({ id }) => id === `Exclusions${number}`)) number++;
        // Fix both expectations before invoking the runtime; never copy an observed result.
        const actions = uncovered.map((projectId, index) => ({
          id: `Project${index + 1}`, operation: 'tasks.review', args: { ...sample.args, projectId },
        }));
        const shown = { id: `Exclusions${number}`, initial: {}, actions,
          expected: actions.map(({ id }) => ({ step: id, facts: sample.facts })) };
        const hidden = { visible: false, sectionId: '', reason: '' };
        coverage = { ...shown, expected: actions.map(({ id }) => ({ step: id, facts: hidden })) };
        const before = await verify({ ...item.sourceBundle, cases: [shown] });
        const after = await verify({ ...initial, cases: [coverage] });
        if (!before.report.passed || !after.report.passed) throw missingCoverage();
      }
      if (expectations === undefined) return { status: 'CHECKED', conflicts: changes, sections: view.sections };
      const rowKey = ({ caseId, step }) => json([caseId, step]);
      const edits = new Map(expectations.map(entry => [rowKey(entry), entry.facts]));
      if (edits.size !== expectations.length || edits.size !== changes.length || changes.some(change => !edits.has(rowKey(change))))
        throw new AppError(409, 'Review and explicitly update each conflicting example first.');
      if (edits.size || coverage) {
        const updatedCases = cases.map(scenario => ({ ...scenario, expected: scenario.expected.map(result => ({
          ...result, facts: edits.get(rowKey({ caseId: scenario.id, step: result.step })) ?? result.facts,
        })) }));
        if (coverage) updatedCases.push(coverage);
        if (Buffer.byteLength(json(updatedCases)) > 32768) throw new AppError(422, 'The checked examples are too large.');
        source = { ...initial, cases: updatedCases };
        ({ bundle, report } = await verify(source));
      }
      if (!miniAppEligible(bundle, report)) throw new AppError(422, 'The view did not match the expected example results.');
      const receipt = commit(owner, extensionId, authorize, () => {
        fence();
        const { programs, ...metadata } = source;
        const id = saveAuthored(owner, extensionId, { ...content(row),
          suite: json({ ...metadata, programs: programs.map(({ source, ...program }) => program) }),
        }, item.binding.host, bundle.manifest);
        const saved = checkReceipt(id, draftVersion + 1, report, true);
        db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,?)')
          .run(saved.evidenceId, owner, id, json(bundle.manifest), bundle.manifest.caseDigest, json(report), 1);
        return saved;
      });
      return { status: 'SAVED', revisionId: receipt.revisionId };
    },
    assertAvailable(owner, extensionId, terminal = false) { draft(owner, extensionId, terminal); },
    assertSharedStudio(owner, extensionId) {
      const state = draft(owner, extensionId);
      if (!sharedStudioItem(state, state.draft_id && revision(owner, state.draft_id, extensionId))) conflict();
    },
    assertWritable(owner, extensionId, { earlierOnly = false } = {}) {
      if (earlierOnly) {
        const item = draft(owner, extensionId);
        const candidate = item.draft_id && revision(owner, item.draft_id, extensionId);
        if (sharedStudioItem(item, candidate)) throw new AppError(409, 'Continue this customization in Shared Studio.');
      }
      requireTask(owner, extensionId);
    },
    executionAvailability() {
      const available = !!host;
      return { available, message: available ? null : 'Task customizations cannot run in this installation yet. Your tasks still work.' };
    },
    hostCatalog() {
      return host ? { ...host.catalog, model: { dcm: host.dcmBytes.toString('utf8'), digest: host.pins.modelDigest,
        hook: host.pins.hook, consumer: host.pins.consumer, compiler: host.pins.compiler } } : { hooks: [] };
    },
    // An offer can be confirmed only in the session it was made in, so the caller says whether one still is.
    collection(owner, { before, offerReady = () => false, reviewPresentation } = {}) {
       const selections = Object.fromEntries(TASK_HOOKS.map(hook => [hook, selectionView(owner, hook)]));
       let names;
      const base = { owner: ownerView(owner), selection: selections[TASK_HOOK], selections, catalog: choices(), hostCatalog: host?.catalog ?? { hooks: [] }, executionAvailability: api.executionAvailability() };
      const anchor = readCursor(before, 'collection', owner);
      if (anchor && !db.prepare('SELECT 1 FROM extensions WHERE owner_id=? AND created_at=? AND id=?').get(owner, anchor.at, anchor.id)) invalidCursor();
      const rows = db.prepare(`SELECT id,created_at AS at FROM extensions WHERE owner_id=? AND deleted_at IS NULL
        ${anchor ? 'AND (created_at<? OR (created_at=? AND id<?))' : ''} ORDER BY created_at DESC,id DESC LIMIT 21`)
        .all(owner, ...(anchor ? [anchor.at, anchor.at, anchor.id] : []));
      return boundedPage(rows, row => {
        const state = draft(owner, row.id), candidate = state.draft_id ? revision(owner, state.draft_id, row.id) : null;
        const excerpt = requestExcerpt(owner, row.id);
         const sharedStudio = sharedStudioItem(state, candidate), latest = sharedStudio && discussionOf(owner, row.id, 'updated_at DESC,rowid DESC');
         const reply = latest && latest.status === 'AWAITING_USER' && JSON.parse(latest.view);
         const waiting = reply && !reply.confirmation && (!reply.proposal ? 'reply'
           : (JSON.parse(latest.state).baseDraft?.draftVersion ?? 0) === state.draft_version && (offerReady(`PERSONAL:${row.id}`, latest) ? 'proposal' : 'expired'));
          const request = excerpt ?? (sharedStudio ? firstRequest(owner, row.id) : undefined);
          const draftView = view(candidate);
          let reviewBlocked;
           const reviewSelection = state.hook_id === PERSONAL_REVIEW ? selectionView(owner, PERSONAL_REVIEW, state.id) : undefined;
           if (reviewSelection && reviewPresentation) {
             const { on, behavior, earlierPersonal, reviewBlocked: blocker } = reviewPresentation(`PERSONAL:${state.id}`) ?? {};
              const active = (on ? behavior : earlierPersonal?.behavior)?.miniApp;
              if (reviewSelection.eligible) {
                reviewSelection.revision.rules = active?.review?.rules;
                 reviewSelection.revision.reviewView = active?.view;
                 reviewSelection.revision.reviewCriteria = active?.settings?.criteria;
              }
              if (draftView) {
                draftView.rules = behavior?.miniApp?.review?.rules;
                 draftView.reviewView = behavior?.miniApp?.view;
                 draftView.reviewCriteria = behavior?.miniApp?.settings?.criteria;
               reviewBlocked = blocker ?? (!draftView.rules ? 'description' : undefined);
             }
          }
           return { ...(sharedStudio && { displayName: reviewSelection
             ? (names ??= reviewNames(owner)).get(state.id) : displayName(owner, state.id, state.name) }), ...(waiting && { waiting }),
            ...(sharedStudio && state.hook_id !== PERSONAL_REVIEW && !candidate && !latest && state.name === UNNAMED && { unused: true }),
            ...(sharedStudio && state.hook_id !== PERSONAL_REVIEW && candidate && wasActivated(owner, candidate.id) && { turnedOff: true }),
           retired: !sharedStudio && !taskItem(owner, state.id), ...(sharedStudio && { sharedStudio }),
           extension: { id: state.id, name: state.name, hookId: state.hook_id, creationOperationId: state.creation_operation_id },
            draftVersion: state.draft_version, draft: draftView, approved: approved(candidate), ...(reviewSelection && { reviewSelection }), ...(reviewBlocked && { reviewBlocked }),
          ...(request === undefined ? {} : { requestExcerpt: request }) };
      }, row => cursor('collection', owner, undefined, row), base, 'items');
    },
    findCreation(owner, operationId) {
      ownerView(owner);
      if (typeof operationId !== 'string' || !operationId || operationId.length > 128) throw new AppError(400, 'Use a valid creation operation.');
      const row = db.prepare('SELECT id FROM extensions WHERE owner_id=? AND creation_operation_id=?').get(owner, operationId);
      if (!row) throw notFound();
      draft(owner, row.id, true);
      return api.state(owner, row.id);
    },
    evidencePage(owner, extensionId, before) {
      draft(owner, extensionId);
      const anchor = readCursor(before, 'evidence', owner, extensionId);
      const linked = 'FROM extension_evidence e JOIN extension_revision_links l ON l.revision_id=e.revision_id AND l.owner_id=e.owner_id WHERE e.owner_id=? AND l.extension_id=?';
      if (anchor && !db.prepare(`SELECT 1 ${linked} AND e.rowid=? AND e.id=?`).get(owner, extensionId, anchor.at, anchor.id)) invalidCursor();
      const rows = db.prepare(`SELECT e.id,e.revision_id AS revisionId,e.rowid AS at ${linked} AND e.rowid<? ORDER BY e.rowid DESC LIMIT 21`)
        .all(owner, extensionId, anchor?.at ?? Number.MAX_SAFE_INTEGER);
      return boundedPage(rows, row => ({ id: row.id, revisionId: row.revisionId }), row => cursor('evidence', owner, extensionId, row));
    },
    revisionPage(owner, extensionId, before) { return withRuntimePackageCheck(() => revisionRows(owner, extensionId, before)); },
    restorePage(owner, extensionId, before) { return withRuntimePackageCheck(() => revisionRows(owner, extensionId, before, true)); },
    state(owner, extensionId, { includeHistory = true } = {}) { return withRuntimePackageCheck(() => {
      const state = draft(owner, extensionId);
      const candidate = state.draft_id ? revision(owner, state.draft_id, extensionId) : null;
      const latest = candidate && latestEvidence(candidate);
      const approval = candidate?.provenance === 'customer' && db.prepare('SELECT evidence_id FROM extension_approvals WHERE owner_id=? AND revision_id=?').get(owner, candidate.id);
      const approvedProof = approval && evidence(owner, approval.evidence_id, extensionId);
      const outdatedTags = !!(latest && outdatedTagExamples(candidate).length);
      const hasApproval = !!approvedProof && approved(candidate, approvedProof);
      const status = latest && sharedEvidenceStatus(candidate, latest);
      const historyPages = () => {
        const targets = api.restorePage(owner, extensionId), proofs = api.evidencePage(owner, extensionId), history = api.history(owner, undefined, extensionId);
        return { restoreTargets: targets.rows, restoreTargetsNext: targets.next, history: history.rows, historyNext: history.next,
          evidenceHistory: proofs.rows, evidenceHistoryNext: proofs.next };
      };
      const first = state.creation_operation_id && db.prepare('SELECT revision_id FROM extension_revision_links WHERE owner_id=? AND extension_id=? ORDER BY rowid LIMIT 1').get(owner, extensionId);
      const legacy = db.prepare(`SELECT s.revision_id,s.generation FROM legacy_extension_selections s
        JOIN extension_revision_links l ON l.owner_id=s.owner_id AND l.revision_id=s.revision_id
        WHERE s.owner_id=? AND s.hook_id=? AND l.extension_id=?`).get(owner, state.hook_id ?? TASK_HOOK, extensionId);
       const sharedStudio = sharedStudioItem(state, candidate);
       return { retired: !sharedStudio && !taskItem(owner, state.id), ...(sharedStudio && { sharedStudio }),
         executionAvailability: api.executionAvailability(), owner: ownerView(owner), extension: { id: state.id, name: state.name, hookId: state.hook_id, creationOperationId: state.creation_operation_id },
        ...(legacy ? { legacySelection: { generation: legacy.generation, revision: view(revision(owner, legacy.revision_id, extensionId)), eligible: false } } : {}),
        creationRevisionId: first?.revision_id ?? null, creationReceipt: first ? { extensionId, revisionId: first.revision_id, draftVersion: 1 } : null,
        catalog: choices(), hostCatalog: host?.catalog ?? { hooks: [] }, draftVersion: state.draft_version,
        revisionId: candidate?.id ?? null, suiteDigest: candidate?.template_id === 'authored' ? stored(candidate)?.pins.suiteDigest ?? null : null,
        draft: view(candidate), evidence: latest ? { id: latest.id, revisionId: candidate.id,
            ...(status ? { ...status, eligible: status.eligible && completeDraftExamples(stored(candidate)) } : { passed: !outdatedTags && passing(candidate, latest),
             ...(outdatedTags && { outdatedTags: true }) }) } : null,
         approved: hasApproval, approvedEvidenceId: hasApproval ? approvedProof.id : null,
         selection: selectionView(owner, state.hook_id ?? TASK_HOOK, extensionId), ...(includeHistory && historyPages()) };
    }); },
    admit(owner, { extensionId, operationId, hash, name, personalReview }, authorize) {
      authorize();
      if (!db.isTransaction) conflict();
      ownerView(owner); creationInput(operationId, hash, name);
      const existing = creation(owner, operationId, hash);
      if (existing) return api.state(owner, existing.id);
      if (typeof extensionId !== 'string' || !extensionId || extensionId.length > 128) throw new AppError(400, 'Use a valid extension identity.');
      if (db.prepare('SELECT 1 FROM extensions WHERE id=?').get(extensionId)) conflict();
      db.prepare('INSERT INTO extensions(id,owner_id,hook_id,name,created_at,creation_operation_id,creation_hash,draft_version,draft_revision_id) VALUES (?,?,?,?,?,?,?,0,NULL)')
         .run(extensionId, owner, personalReview ? PERSONAL_REVIEW : null, name.trim(), Date.now(), operationId, hash);
       if (personalReview) db.prepare('INSERT INTO personal_review_selections(owner_id,extension_id,generation) VALUES (?,?,0)').run(owner, extensionId);
      authorize(); return api.state(owner, extensionId);
    },
    delete(owner, input, authorize, assertIdle = () => {}) {
      return transaction(db, () => {
        authorize();
        if (typeof input.expectedName !== 'string' || !input.expectedName.isWellFormed()
            || !Number.isSafeInteger(input.draftVersion) || input.draftVersion < 0
            || !Number.isSafeInteger(input.generation) || input.generation < 0) throw new AppError(400, 'Use the exact name, draft version and selection generation.');
        const retained = db.prepare('SELECT deleted_at FROM extensions WHERE owner_id=? AND id=?').get(owner, input.extensionId);
        if (!retained) throw notFound();
        if (retained.deleted_at !== null) return { extensionId: input.extensionId, deletedAt: retained.deleted_at };
         const state = draft(owner, input.extensionId), active = selection(owner, state.hook_id ?? TASK_HOOK, input.extensionId);
        if (state.hook_id === PERSONAL_REVIEW) conflict();
        if (state.name !== input.expectedName || state.draft_version !== input.draftVersion || active.generation !== input.generation) conflict();
        assertIdle();
        if (db.prepare("SELECT 1 FROM authoring_conversations c JOIN extension_conversation_links l ON l.conversation_id=c.id AND l.owner_id=c.owner_id WHERE l.owner_id=? AND l.extension_id=? AND c.status IN ('RUNNING','CANCELLING')").get(owner, input.extensionId)) {
          const error = new AppError(409, 'Open this customization and use Stop, then wait for authoring to settle before deleting it.'); error.code = 'CUSTOMIZATION_BUSY'; throw error;
        }
        if (active.revision_id && db.prepare('SELECT 1 FROM extension_revision_links WHERE owner_id=? AND extension_id=? AND revision_id=?')
          .get(owner, input.extensionId, active.revision_id) && !isTaskBundle(JSON.parse(active.binding_pins)?.format))
          change(owner, active.generation, null, 'disable', state.hook_id ?? TASK_HOOK);
        const deletedAt = Date.now();
        revokeTaskAdmissions(db, owner, input.extensionId);
        db.prepare('UPDATE extensions SET deleted_at=? WHERE owner_id=? AND id=?').run(deletedAt, owner, input.extensionId);
        authorize();
        return { extensionId: input.extensionId, deletedAt };
      });
    },
    rename(owner, input, authorize) {
      commit(owner, input.extensionId, authorize, () => {
        for (const [field, value] of Object.entries({ name: input.name, expectedName: input.expectedName })) {
          if (typeof value !== 'string' || !value.isWellFormed() || field === 'name' && value.includes('\0') || !value.trim() || Array.from(field === 'name' ? value.trim() : value).length > 80)
            throw new AppError(400, 'Use a name of 1–80 characters.');
        }
        const state = draft(owner, input.extensionId);
        if (state.name !== input.expectedName) conflict();
        const name = input.name.trim();
        if (state.name !== name) db.prepare('UPDATE extensions SET name=? WHERE owner_id=? AND id=?').run(name, owner, input.extensionId);
      }); return api.state(owner, input.extensionId);
    },
    // Retained-format support only: no app route creates these. Native tests use them to build earlier saved work.
    async compile(owner, input, authorize, { signal, confirmed } = {}) {
      authorize(); abort(signal); const state = draft(owner, input.extensionId);
      requireTask(owner, input.extensionId);
      if (!TASK_HOOKS.includes(input.hookId) || state.hook_id !== null && state.hook_id !== input.hookId) throw new AppError(400, 'Choose the discovered task trigger.');
      if (state.draft_version !== input.draftVersion) conflict();
      const { value, chosenHost } = await compileValue(input, authorize, signal);
      if (confirmed) {
        checkScenarios(value.artifact, chosenHost, confirmed.cases);
        value.suite = json(confirmed.cases);
      }
      commit(owner, input.extensionId, authorize, () => {
        abort(signal); if (draft(owner, input.extensionId).draft_version !== input.draftVersion) conflict();
        const id = saveAuthored(owner, input.extensionId, value, chosenHost);
        confirmed?.saved({ revisionId: id, draftVersion: input.draftVersion + 1, suiteDigest: authoredPins(value, chosenHost).suiteDigest });
      }); return api.state(owner, input.extensionId);
    },
    // Retained-format support only: no app route creates these. Native tests use them to build earlier saved work.
    async confirmSharedCompletion(owner, input, authorize, { signal, saved, checked, prepared } = {}) {
      const { extensionId, revisionId, draftVersion, generation, offer } = input;
      const { source, cases, hook, harness } = completionOffer(offer), chosenHost = sharedHost('PERSONAL', harness);
      const snapshot = () => {
        authorize(); abort(signal);
        const item = draft(owner, extensionId);
        if ((item.hook_id !== null && item.hook_id !== hook) || item.draft_version !== draftVersion
            || item.draft_id !== revisionId || selection(owner, hook).generation !== generation) conflict();
      };
      snapshot();
      const { value } = await compileValue({ source }, snapshot, signal, chosenHost);
      const manifest = scopedCompletionManifest('PERSONAL', owner, source, value.artifact, cases, harness);
      readCompletionManifest('PERSONAL', owner, manifest, source, value.artifact, cases);
      prepared?.(manifest.hooks[hook].artifactDigest);
      value.suite = json(cases);
      const id = commit(owner, extensionId, () => { authorize(); abort(signal); }, () => {
        snapshot();
        const revisionId = saveAuthored(owner, extensionId, value, chosenHost, manifest);
        saved?.({ revisionId, draftVersion: draftVersion + 1 });
        return revisionId;
      }, false);
      const exact = () => {
        authorize(); abort(signal);
        if (selection(owner, hook).generation !== generation) conflict();
        return currentDraft(owner, { extensionId, revisionId: id, draftVersion: draftVersion + 1 });
      };
      const row = exact(), binding = sharedBinding(row);
      const report = await checkSharedCompletion(binding, id, owner, [], exact), proofId = randomUUID();
      const result = { revisionId: id, draftVersion: draftVersion + 1, evidenceId: proofId, passed: report.passed,
        eligible: completionProofMatches(binding, id, report) };
      commit(owner, extensionId, exact, () => {
        db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,?)')
          .run(proofId, owner, id, row.identity, manifest.caseDigest, json(report), Number(report.passed));
        checked?.(result);
      });
      return result;
    },
    bundleSelection(owner) {
      return Object.fromEntries(bundleHooks.map(hook => {
        const { revision_id, generation } = selection(owner, hook);
        return [hook, { revisionId: revision_id, generation }];
      }));
    },
    bundleOccupied(owner, manifest, candidate) {
      const hooks = presentHooks(manifest), current = api.bundleSelection(owner);
      const outgoing = current[hooks[0]].revisionId;
      if (hooks.some(hook => current[hook].revisionId !== outgoing)) return true;
      if (!outgoing) return false;
      if (bundleHooks.some(hook => !hooks.includes(hook) && current[hook].revisionId === outgoing)) return true;
      if (outgoing === candidate) return false;
      const link = db.prepare('SELECT extension_id FROM extension_revision_links WHERE owner_id=? AND revision_id=?').get(owner, candidate);
      const previous = db.prepare('SELECT extension_id FROM extension_revision_links WHERE owner_id=? AND revision_id=?').get(owner, outgoing);
      if (!link || link.extension_id !== previous?.extension_id) return true;
      const prior = JSON.parse(revision(owner, outgoing, link.extension_id).identity);
      return !isTaskBundle(prior.format) || json(presentHooks(prior)) !== json(hooks);
    },
    bundleOccupantNames(owner, hooks) {
      return api.bundleOccupants(owner, hooks).map(({ name }) => name);
    },
    bundleOccupants(owner, hooks) {
      const rows = db.prepare(`SELECT DISTINCT e.id,CAST(e.name AS BLOB) AS name FROM extension_selections s
        JOIN extension_revision_links l ON l.owner_id=s.owner_id AND l.revision_id=s.revision_id
        JOIN extensions e ON e.owner_id=l.owner_id AND e.id=l.extension_id
        WHERE s.owner_id=? AND s.hook_id IN (${hooks.map(() => '?').join(',')}) ORDER BY name`).all(owner, ...hooks);
      return rows.map(({ id, name }) => ({ id, name: displayName(owner, id, Buffer.from(name).toString('utf8')) }));
    },
    async confirmTaskBundle(owner, input, authorize, { signal, saved, checked, prepared } = {}) {
      const { extensionId, revisionId, draftVersion, selections, offer, format = BUNDLE_MANIFEST, harness } = input;
      const exact = (version, id) => {
        authorize(); abort(signal);
        const state = draft(owner, extensionId);
        const identity = state.draft_id && JSON.parse(revision(owner, state.draft_id, extensionId).identity);
        const live = api.bundleSelection(owner);
        if (state.draft_id !== id || state.draft_version !== version
          || (format === BUNDLE_MANIFEST ? state.hook_id !== null && state.hook_id !== TASK_HOOK || identity && identity.format !== BUNDLE_MANIFEST
            : identity && identity.format !== SHARED_MANIFEST && !isTaskBundle(identity.format))
          || Object.entries(selections).some(([hook, selected]) => json(selected) !== json(live[hook]))) conflict();
      };
      const before = () => exact(draftVersion, revisionId);
      const bundle = await compileTaskBundle(compiler, 'PERSONAL', owner, offer, before, signal, format, harness);
      const primary = primaryHook(bundle.manifest), hooks = presentHooks(bundle.manifest);
      if (json(Object.keys(selections).sort()) !== json([...hooks].sort())) conflict();
      prepared?.(bundle.executableIdentity);
      const id = commit(owner, extensionId, authorize, () => {
        before();
        const value = { label: format === BUNDLE_MANIFEST ? 'Task lifecycle rule' : 'Task rule',
          source: Buffer.from(bundle.sources[primary]), artifact: bundle.artifacts[primary], suite: json(bundle.cases) };
        const id = saveAuthored(owner, extensionId, value, bundle.bindings[primary].host, bundle.manifest);
        for (const hook of hooks.filter(hook => hook !== primary))
          db.prepare('INSERT INTO shared_personal_hook_payloads VALUES (?,?,?,?,?)')
            .run(owner, id, hook, Buffer.from(bundle.sources[hook]), bundle.artifacts[hook]);
        saved?.({ revisionId: id, draftVersion: draftVersion + 1 });
        return id;
      }, false);
      const current = () => exact(draftVersion + 1, id);
      const report = await checkTaskBundle(bundle, id, owner, [], current), evidenceId = randomUUID();
      const result = { revisionId: id, draftVersion: draftVersion + 1, evidenceId, passed: report.passed, eligible: report.eligible };
      commit(owner, extensionId, current, () => {
        db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,?)')
          .run(evidenceId, owner, id, json(bundle.manifest), bundle.manifest.caseDigest, json(report), Number(report.passed));
        checked?.(result);
      });
      return result;
    },
     preparedSelection(owner, hook = BEFORE_CREATE, extensionId) {
       const { revision_id: revisionId, generation, binding_pins: pins } = selection(owner, hook, extensionId);
      return { revisionId, generation, pinsDigest: pins === null ? null : digest(pins) };
    },
    preparedDraftBase(owner, extensionId) {
      const state = draft(owner, extensionId);
      const row = state.draft_id && revision(owner, state.draft_id, extensionId);
      const hook = state.hook_id === PERSONAL_REVIEW ? PERSONAL_REVIEW : BEFORE_CREATE;
      const { revisionId: selectionRevisionId, generation, pinsDigest: selectionPinsDigest } = api.preparedSelection(owner, hook, extensionId);
      return { revisionId: row?.id ?? null, draftVersion: state.draft_version,
        suiteDigest: stored(row)?.pins.suiteDigest ?? null, generation, selectionRevisionId, selectionPinsDigest };
    },
    preparedSelections(owner, extensionId) {
       const hooks = extensionId && isReview(owner, extensionId) ? [PERSONAL_REVIEW] : TASK_HOOKS;
       return Object.fromEntries(hooks.map(hook => [hook, api.preparedSelection(owner, hook, extensionId)]));
    },
    semanticsCurrent: (extensionId, source) => ['SAME', 'COMPATIBLE'].includes(semanticsStatus(source, semantics({ target: `PERSONAL:${extensionId}` }))),
    preparedSelectionCurrent(owner, extensionId, bases) {
      try { exactPreparedSelection(owner, extensionId, bases); return true; } catch { return false; }
    },
    validatePreparedPlan(owner, extensionId, programs, cases, view, params) {
      validatePersonalMiniAppPlan(programs, cases, view);
      if (Buffer.byteLength(json(cases)) > 32768) throw new PreparationError('CANDIDATE_TOO_LARGE', '/cases');
      const state = draft(owner, extensionId);
      const models = Object.fromEntries(programs.map(({ entrypoint, model }) => [entrypoint, model]));
      const primary = preparedPrimary({ hooks: models });
      if (state.hook_id !== null && state.hook_id !== primary || primary === PERSONAL_REVIEW && state.hook_id !== PERSONAL_REVIEW)
        throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/programs');
      if (primary === PERSONAL_REVIEW) {
        const unavailable = unavailableReviewProject(db, owner, programs, cases, params);
        if (unavailable) throw new PreparationError('PROJECT_UNAVAILABLE', unavailable);
      }
      if (state.draft_id) {
        const prior = stored(revision(owner, state.draft_id, extensionId));
        // A narrower native check cannot replace a composed rule or switch the saved model's grants.
        const original = prior?.miniApp
          ? Object.fromEntries(prior.sourceBundle.programs.map(({ entrypoint, model }) => [entrypoint, model]))
          : prior && !prior.bundle ? { [prior.pins.hook]: prior.pins.modelRef?.digest } : null;
        const configuredSuccessor = primary === PERSONAL_REVIEW
          && original?.[PERSONAL_REVIEW] === personalReviewDefinition().pins.modelDigest
          && models[PERSONAL_REVIEW] === personalReviewDefinition(true).pins.modelDigest;
        if (!configuredSuccessor && json(original) !== json(models))
          throw new PreparationError('BASE_MODEL_UNSUPPORTED', '/programs/0/model');
      }
       const active = Object.fromEntries(Object.keys(models).map(hook => [hook, api.preparedSelection(owner, hook, extensionId)]));
      try { exactPreparedSelection(owner, extensionId, active); }
      catch {
        const occupied = Object.keys(active).find(hook => active[hook].revisionId !== null);
        throw new PreparationError('SELECTION_OCCUPIED', occupied ? `/selection/${occupied}` : '/base');
      }
    },
    stoppedSelection(owner, id, extensionId) { return !!stoppedSelection(owner, revision(owner, id, extensionId)); },
    wasActivated, displayName,
    // The check is intact, but its examples never reach every part of the rule. Running them again cannot change that.
    examplesFallShort(owner, extensionId, revisionId) {
      const row = revision(owner, revisionId, extensionId), status = sharedEvidenceStatus(row, latestEvidence(row));
       return status.passed && (!status.eligible || !completeDraftExamples(stored(row)));
    },
    // Checks the exact saved source again against what is in use now. No assistant is involved; the result needs its own approval.
    async recheckPreparedMiniApp(owner, extensionId, { revisionId, draftVersion, selections }, authorize, controls) {
      authorize();
      const item = stored(currentDraft(owner, { extensionId, revisionId, draftVersion }));
      if (!item.miniApp) conflict();
      return api.confirmPreparedMiniApp(owner, extensionId, { base: { draftVersion, revisionId, hookSelections: selections },
        source: item.sourceBundle, artifacts: Object.fromEntries(Object.entries(item.miniApp.bindings).map(([hook, { artifact }]) => [hook, artifact])),
        bundleDigest: item.miniApp.bundleDigest }, authorize, controls);
    },
    prepareMiniApp(owner, extensionId, { base, source, artifacts, bundleDigest }, authorize, { signal, saved, checked } = {}) {
      if (!base.hookSelections && (source.programs.length !== 1 || source.programs[0].entrypoint !== BEFORE_CREATE)) conflict();
      const selectionBase = base.hookSelections
        ? Object.fromEntries(source.programs.map(({ entrypoint }) => [entrypoint, base.hookSelections[entrypoint]]))
        : { [BEFORE_CREATE]: { revisionId: base.selectionRevisionId, generation: base.generation, pinsDigest: base.selectionPinsDigest } };
      const exact = (version, id) => {
        authorize(); abort(signal);
        const state = draft(owner, extensionId);
        if (state.draft_version !== version || state.draft_id !== id) conflict();
        exactPreparedSelection(owner, extensionId, selectionBase);
      };
      const before = () => exact(base.draftVersion, base.revisionId);
      before();
      api.validatePreparedPlan(owner, extensionId, source.programs, source.cases, source.view, source.params);
      requireCompatibleSemantics(source, semantics({ target: `PERSONAL:${extensionId}` }));
      const sourceBundle = { ...source, selectionBase, proofVersion: 2 };
      const miniApp = readPersonalMiniApp(extensionId, sourceBundle, artifacts);
      if (miniApp.bundleDigest !== bundleDigest || miniApp.configDigest !== undefined && !currentReviewSettings(sourceBundle)) conflict();
      const { programs, ...metadata } = sourceBundle;
      const primary = preparedPrimary(miniApp.manifest), binding = miniApp.bindings[primary];
       const save = () => {
        before();
        const id = saveAuthored(owner, extensionId, { label: primary === PERSONAL_REVIEW ? 'Weekly review' : primary === BEFORE_CREATE ? 'Task save rule' : 'Task workflow',
          source: Buffer.from(programs.find(program => program.entrypoint === primary).source),
          artifact: binding.artifact, suite: json({ ...metadata, programs: programs.map(({ source, ...program }) => program) }) }, binding.host, miniApp.manifest);
        for (const { entrypoint, source } of programs.filter(program => program.entrypoint !== primary)) {
          db.prepare('INSERT INTO shared_personal_hook_payloads VALUES (?,?,?,?,?)')
            .run(owner, id, entrypoint, Buffer.from(source), miniApp.bindings[entrypoint].artifact);
        }
        saved?.({ revisionId: id, draftVersion: base.draftVersion + 1 });
        exact(base.draftVersion + 1, id);
        return id;
       };
       const after = id => exact(base.draftVersion + 1, id);
       async function check(fence, checkSignal) {
         const report = await checkMiniApp(miniApp, owner, () => { abort(checkSignal); fence(); }, checkSignal);
         if (!miniAppReportMatches(miniApp, report)) conflict();
         return report;
       }
        const eligible = report => completeDraftExamples({ miniApp, sourceBundle }) && miniAppEligible(miniApp, report);
       function record(id, report) {
         after(id);
         const result = checkReceipt(id, base.draftVersion + 1, report, eligible(report));
         db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,?)')
           .run(result.evidenceId, owner, id, json(miniApp.manifest), miniApp.manifest.caseDigest, json(report), Number(report.passed));
         checked?.(result);
         return result;
       }
       const activate = result => {
         const input = { extensionId, revisionId: result.revisionId, draftVersion: result.draftVersion, evidenceId: result.evidenceId,
           generation: selectionBase[primary].generation };
         api.approve(owner, input, authorize, true);
         api.activate(owner, input, authorize, true);
         return personalDecisionReceipt(owner, extensionId, result.revisionId, result.evidenceId, primary);
       };
       return { bundle: miniApp, before, after, save, check, eligible, record, activate };
    },
    activateCheckedReview(owner, input, authorize) {
      if (!isReview(owner, input.extensionId)) throw notFound();
      const row = currentDraft(owner, input), proof = latestEvidence(row);
      if (!proof || proof.id !== input.evidenceId || !passing(row, proof)
          || selection(owner, PERSONAL_REVIEW, input.extensionId).revision_id === row.id) conflict();
      const exact = { ...input, evidenceId: proof.id };
      api.approve(owner, exact, authorize, true);
      api.activate(owner, exact, authorize, true);
      return { revisionId: row.id, evidenceId: proof.id, draftVersion: input.draftVersion,
        ...personalDecisionReceipt(owner, input.extensionId, row.id, proof.id, PERSONAL_REVIEW) };
    },
    async confirmPreparedMiniApp(owner, extensionId, proposal, authorize, controls = {}) {
       const operation = api.prepareMiniApp(owner, extensionId, proposal, authorize, controls);
       const id = commit(owner, extensionId, authorize, operation.save, false);
       const deadline = AbortSignal.timeout(15000);
       const signal = controls.signal ? AbortSignal.any([controls.signal, deadline]) : deadline;
       const after = () => operation.after(id);
       const report = await operation.check(after, signal);
       return commit(owner, extensionId, () => { abort(signal); after(); }, () => operation.record(id, report));
    },
    activateTaskBundle(owner, input, authorize) {
      return commit(owner, input.extensionId, authorize, () =>
        switchBundle(owner, currentDraft(owner, input), input.generations, input.evidenceId));
    },
    taskBundleSource(owner, id, extensionId) {
      const record = revision(owner, id, extensionId), item = stored(record);
      if (!item?.bundle) throw notFound();
      return item.bundle;
    },
    // Retained-format support only: no app route creates these. Native tests use them to build earlier saved work.
    restart(owner, input, authorize) {
      commit(owner, input.extensionId, authorize, () => {
         const state = draft(owner, input.extensionId), active = selection(owner, state.hook_id ?? TASK_HOOK, input.extensionId);
        if (state.draft_version !== input.draftVersion || active.generation !== input.generation || active.revision_id !== input.revisionId) conflict();
        const row = revision(owner, input.revisionId, input.extensionId);
        if (!eligible(row) || stored(row).binding) conflict();
        if (state.draft_id && state.draft_id !== row.id) db.prepare('INSERT INTO extension_history(owner_id,revision_id,generation,operation) VALUES (?,?,?,?)')
          .run(owner, state.draft_id, active.generation, 'draft-superseded');
        saveAuthored(owner, input.extensionId, content(row), definition(row));
      }); return api.state(owner, input.extensionId);
    },
    async proposeScenarios(owner, input, authorize, { signal } = {}) {
      authorize(); abort(signal); const row = currentDraft(owner, input), item = stored(row);
      if (item.binding) conflict();
      if (!Array.isArray(input.cases) || input.cases.length < 1 || input.cases.length > 8
          || input.cases.some(text => typeof text !== 'string' || !text.length || Buffer.byteLength(text) > 65536 || Buffer.from(text).toString('utf8') !== text))
        throw new AppError(400, 'Supply 1–8 case JSON strings, at most 65,536 UTF-8 bytes each.');
      const suiteBytes = json(input.cases);
      if (Buffer.byteLength(suiteBytes) > 131072) throw new AppError(413, 'The complete scenario suite exceeds 128 KiB.');
      authorize(); abort(signal);
      checkScenarios(item.artifactBytes, definition(row), input.cases);
      commit(owner, input.extensionId, authorize, () => {
        abort(signal); currentDraft(owner, input);
        const value = content(row); saveAuthored(owner, input.extensionId, { ...value, suite: suiteBytes }, definition(row));
      }); return api.state(owner, input.extensionId);
    },
    source(owner, id, extensionId) {
      draft(owner, extensionId);
      const row = revision(owner, id, extensionId), item = stored(row);
      if (!item || item.identity !== row.identity) throw notFound();
      return { extensionId, revisionId: id, source: item.source, artifact: item.artifactBytes.toString('utf8'), pins: JSON.parse(row.identity),
        cases: item.sourceBundle?.cases ?? (item.suite ? JSON.parse(item.suite) : []),
        ...(item.sourceBundle && { sourceBundle: item.sourceBundle }),
        suiteDigest: item.pins.suiteDigest, hostCases: [], ruleDescription: description(row, item) };
    },
    async simulate(owner, input, authorize, { signal, checked } = {}) {
      authorize(); abort(signal); const row = currentDraft(owner, input), item = stored(row);
      if (item.binding) conflict();
      if (!item.suite) throw new AppError(409, 'Save independent examples for this revision before running checks.');
      if (simulations.has(owner) || simulations.size >= 2) throw new AppError(429, 'Sample checks are busy. Try again after the current check finishes.');
      simulations.add(owner);
      try {
        const rawCases = JSON.parse(item.suite);
        checkScenarios(item.artifactBytes, definition(row), rawCases);
        const result = await runTaskSimulation({ artifactBytes: item.artifactBytes, host: definition(row), scenarios: rawCases, signal });
        authorize(); abort(signal);
        const { reports } = result;
        const suiteDigest = suiteIdentity(row);
        const payload = json({ identity: { dependencies: item.pins, ...taskEffectVersions(definition(row)), suiteDigest }, reports });
        if (Buffer.byteLength(payload) > 131072) throw new AppError(413, 'Sample evidence exceeds the host limit.');
        commit(owner, input.extensionId, authorize, () => {
          abort(signal); currentDraft(owner, input);
          const proof = { owner_id: owner, revision_id: row.id, identity: row.identity, suite_identity: suiteDigest, payload, passed: reports.length === rawCases.length && reports.every(entry => entry.report.status === 'PASS') ? 1 : 0 };
           const id = randomUUID(), passed = passing(row, proof);
           db.prepare('INSERT INTO extension_evidence VALUES (?,?,?,?,?,?,?)').run(id, owner, row.id, proof.identity, suiteDigest, payload, passed ? 1 : 0);
           checked?.({ evidenceId: id, eligible: passed });
        }); return api.state(owner, input.extensionId);
      } finally { simulations.delete(owner); }
    },
     approve(owner, input, authorize, inTransaction = false) {
       const write = () => {
         const row = currentDraft(owner, input), proof = evidence(owner, input.evidenceId, input.extensionId);
          const item = stored(row);
          requireCompleteExamples(item);
         if (item?.miniApp?.configDigest !== undefined && !currentReviewSettings(item.sourceBundle)) conflict();
         if (item.miniApp) {
           if (item.pins.hook === PERSONAL_REVIEW && unavailableReviewProject(db, owner, item.sourceBundle.programs, item.sourceBundle.cases, item.sourceBundle.params)) conflict();
          requireCompatibleSemantics(item.sourceBundle, semantics({ target: `PERSONAL:${input.extensionId}` }));
          exactPreparedSelection(owner, input.extensionId, item.sourceBundle.selectionBase);
        }
        if (!passing(row, proof) || outdatedTagExamples(row).length || item.binding && latestEvidence(row)?.id !== proof.id) conflict();
        db.prepare('INSERT INTO extension_approvals VALUES (?,?,?) ON CONFLICT(owner_id,revision_id) DO UPDATE SET evidence_id=excluded.evidence_id').run(owner, row.id, proof.id);
       };
       if (inTransaction === true) { authorize(); write(); return; }
       commit(owner, input.extensionId, authorize, write);
       return api.state(owner, input.extensionId);
    },
     activate(owner, input, authorize, inTransaction = false) {
       const write = () => {
         const row = currentDraft(owner, input);
          const item = stored(row);
          requireCompleteExamples(item);
         if (item?.miniApp?.configDigest !== undefined && !currentReviewSettings(item.sourceBundle)) conflict();
         if (item.binding && latestEvidence(row)?.id !== input.evidenceId) conflict();
        if (item.miniApp) {
           if (item.pins.hook === PERSONAL_REVIEW && unavailableReviewProject(db, owner, item.sourceBundle.programs, item.sourceBundle.cases, item.sourceBundle.params)) conflict();
          requireCompatibleSemantics(item.sourceBundle, semantics({ target: `PERSONAL:${input.extensionId}` }));
          const bases = stoppedSelection(owner, row, item)
            ?? exactPreparedSelection(owner, input.extensionId, item.sourceBundle.selectionBase);
          if (input.generation !== bases[item.pins.hook].generation) conflict();
          for (const [hook, base] of Object.entries(bases))
             change(owner, base.generation, row, 'activate', hook, input.evidenceId, hook === item.pins.hook, input.extensionId);
          return;
        }
        change(owner, input.generation, row, 'activate', item.pins.hook, input.evidenceId);
       };
       if (inTransaction === true) { authorize(); write(); return; }
       commit(owner, input.extensionId, authorize, write);
      return api.state(owner, input.extensionId);
    },
    disable(owner, input, authorize) {
      commit(owner, input.extensionId, authorize, () => {
        const state = draft(owner, input.extensionId), active = selection(owner, state.hook_id ?? TASK_HOOK, input.extensionId);
       if (state.hook_id === PERSONAL_REVIEW) conflict();
        if (!active.revision_id) conflict();
        revision(owner, active.revision_id, input.extensionId);
        if (isTaskBundle(JSON.parse(active.binding_pins)?.format)) {
          if (active.generation !== input.generation || presentHooks(JSON.parse(revision(owner, active.revision_id).identity))
            .some(hook => selection(owner, hook).revision_id !== active.revision_id)) conflict();
        } else change(owner, input.generation, null, 'disable', state.hook_id ?? TASK_HOOK);
        revokeTaskAdmissions(db, owner, input.extensionId);
      }, false); return api.state(owner, input.extensionId);
    },
    rollback(owner, input, authorize) {
      commit(owner, input.extensionId, authorize, () => {
        const row = revision(owner, input.revisionId, input.extensionId);
        if (!db.prepare("SELECT 1 FROM extension_history WHERE owner_id=? AND revision_id=? AND operation IN ('operator','activate','rollback')").get(owner, row.id)) conflict();
        const item = stored(row);
        if (!item || item.legacy || item.binding) conflict();
        change(owner, input.generation, row, 'rollback', item.pins.hook);
      }); return api.state(owner, input.extensionId);
    },
    currentReviewEvidence(owner, input) {
      const row = currentDraft(owner, input), pins = JSON.parse(row.identity);
      if (!input.suiteDigest || pins.suiteDigest !== input.suiteDigest) return null;
      const proof = latestEvidence(row);
      if (!proof || proof.identity !== row.identity || proof.suite_identity !== suiteIdentity(row) || Buffer.byteLength(proof.payload) > 131072) return null;
      const view = api.evidence(owner, proof.id, input.extensionId);
      return view.id === proof.id && view.revisionId === row.id
        && json(view.identity) === json({ dependencies: pins, ...taskEffectVersions(definition(row)), suiteDigest: proof.suite_identity }) ? view : null;
    },
    evidence(owner, id, extensionId) {
      draft(owner, extensionId);
      const proof = evidence(owner, id, extensionId), row = revision(owner, proof.revision_id, extensionId);
      const payload = JSON.parse(proof.payload);
      if (sharedStudioItem({}, row))
        return { id, revisionId: row.id, ...payload, ...sharedEvidenceStatus(row, proof) };
      if (!Array.isArray(payload?.reports)) throw new AppError(503, 'The exact saved example results are unavailable.');
      let originals = [], affectedCases = [], associated = false;
      try {
        const item = stored(row);
        if (item && !item.legacy && proof.identity === row.identity && proof.suite_identity === suiteIdentity(row)
            && json(payload.identity) === json({ dependencies: item.pins, ...taskEffectVersions(definition(row)), suiteDigest: proof.suite_identity })) {
          originals = cases(row); affectedCases = outdatedTagExamples(row); associated = true;
        }
      }
      catch { /* Historical proof remains readable without borrowing current scenario metadata. */ }
      const reports = payload.reports.map(item => {
        const original = originals.find(example => example.id === item.id);
        if (!original) return item;
        const projectName = id => typeof id === 'string'
          ? db.prepare("SELECT name || iif(deleted_at IS NULL,'',' (deleted)') AS name FROM projects WHERE owner_id=? AND id=? AND mode='PERSONAL'").get(owner, id)?.name ?? 'Example project' : undefined;
        const decorate = rows => rows === null ? null : rows?.map(value => ({ ...value, projectName: projectName(value.projectId) }));
        const scenario = item.report.scenario;
        return { ...item, expected: { ...item.expected, createdTasks: decorate(item.expected.createdTasks) },
          report: { ...item.report, scenario: scenario?.task ? { ...scenario, task: { ...scenario.task,
            projectName: projectName(scenario.task.projectId) } } : scenario,
            observed: item.report.observed ? { ...item.report.observed, createdTasks: decorate(item.report.observed.createdTasks) } : undefined } };
      });
      const historical = stored(row)?.legacy === true;
      return { id: proof.id, revisionId: proof.revision_id, kind: row.template_id === 'authored' ? 'authored' : 'prepared',
        ...payload, reports, summary: associated && !affectedCases.length ? evidenceSummary({ reports }, originals.map(item => item.bytes.toString('utf8'))) : null,
        passed: !affectedCases.length && (historical ? proof.passed === 1 : passing(row, proof)),
        ...(affectedCases.length && { outdatedTags: { cases: affectedCases, recordedPassed: proof.passed === 1 } }),
        ...(historical ? { historical: true } : {}) };
    },
    history(owner, before, extensionId) {
      ownerView(owner);
      if (extensionId !== undefined) draft(owner, extensionId);
      if (before !== undefined) {
        if (!Number.isSafeInteger(before) || before <= 0) invalidCursor();
        const anchor = extensionId === undefined
          ? db.prepare('SELECT 1 FROM extension_history WHERE owner_id=? AND id=?').get(owner, before)
          : db.prepare('SELECT 1 FROM extension_history h JOIN extension_revision_links l ON l.revision_id=h.revision_id AND l.owner_id=h.owner_id WHERE h.owner_id=? AND h.id=? AND l.extension_id=?').get(owner, before, extensionId);
        if (!anchor) invalidCursor();
      }
      const rows = extensionId === undefined
        ? db.prepare('SELECT h.id,h.generation,h.operation,h.revision_id AS revisionId FROM extension_history h WHERE h.owner_id=? AND h.id<? AND (h.revision_id IS NULL OR EXISTS(SELECT 1 FROM extension_revision_links l JOIN extensions e ON e.id=l.extension_id AND e.owner_id=l.owner_id WHERE l.owner_id=h.owner_id AND l.revision_id=h.revision_id AND e.deleted_at IS NULL)) ORDER BY h.id DESC LIMIT 21').all(owner, before ?? Number.MAX_SAFE_INTEGER)
        : db.prepare('SELECT h.id,h.generation,h.operation,h.revision_id AS revisionId FROM extension_history h JOIN extension_revision_links l ON l.revision_id=h.revision_id AND l.owner_id=h.owner_id WHERE h.owner_id=? AND h.id<? AND l.extension_id=? ORDER BY h.id DESC LIMIT 21').all(owner, before ?? Number.MAX_SAFE_INTEGER, extensionId);
      return withRuntimePackageCheck(() => boundedPage(rows, row => ({ ...row, label: row.revisionId
        ? stored(revision(owner, row.revisionId, extensionId))?.label ?? 'Unavailable saved change' : null }), row => row.id));
    },
    capture(owner, hookId = TASK_HOOK) {
      const selected = selection(owner, hookId);
      if (!selected.revision_id) return null;
      const row = revision(owner, selected.revision_id);
      return eligible(row) ? { owner, hookId, generation: selected.generation, revisionId: row.id, template: stored(row) } : null;
    },
    current(captured) {
      try {
        const live = selection(captured.owner, captured.hookId ?? TASK_HOOK);
        return live.generation === captured.generation && live.revision_id === captured.revisionId && eligible(revision(captured.owner, captured.revisionId));
      } catch { return false; }
    },
    execution(owner, revisionId, extensionId) {
      const row = revision(owner, revisionId, extensionId);
      requireTask(owner, extensionId);
      const item = stored(row);
      if (!item || item.legacy) throw new AppError(503, 'The exact saved execution dependencies are unavailable.');
      if (!availableDefinitions.has(definitionKey(item.pins))) throw new AppError(503, 'The exact saved execution dependencies are unavailable.');
      return { artifactBytes: item.artifactBytes, host: definition(row), pins: item.pins };
    },
    admissionCurrent(context) {
      try {
        const state = draft(context.owner, context.itemId), row = revision(context.owner, context.revisionId, context.itemId), item = stored(row);
        if (state.hook_id !== context.hookId || !item || item.binding || !eligible(row) || !matchesHost(definition(row), context.pins)) return false;
        if (!Object.entries(item.pins).every(([key, value]) => json(context.pins[key]) === json(value))) return false;
        const capturedProof = context.pins.approvedEvidenceId && evidence(context.owner, context.pins.approvedEvidenceId, context.itemId);
        return !!capturedProof && capturedProof.revision_id === row.id && passing(row, capturedProof);
      } catch { return false; }
    },
    sharedBeforeCreateBinding(owner, selected) {
      if (isTaskBundle(JSON.parse(selected.binding_pins)?.format))
        return api.selectedTaskBundle(owner, selected).bindings.TaskBeforeCreate;
      const row = revision(owner, selected.revision_id), item = stored(row);
      if (item?.binding?.hook !== 'TaskBeforeCreate' || !db.prepare(`SELECT 1 FROM extensions e JOIN extension_revision_links l
         ON l.extension_id=e.id AND l.owner_id=e.owner_id WHERE l.owner_id=? AND l.revision_id=?
         AND e.deleted_at IS NULL AND e.hook_id='TaskBeforeCreate'`).get(owner, row.id)) conflict();
      const active = JSON.parse(selected.binding_pins);
      const proof = active.approvedEvidenceId && evidence(owner, active.approvedEvidenceId);
      if (!proof || json(active) !== json({ ...item.pins, approvedEvidenceId: proof.id })
          || !db.prepare('SELECT 1 FROM extension_approvals WHERE owner_id=? AND revision_id=? AND evidence_id=?').get(owner, row.id, proof.id)
          || !passing(row, proof, item.binding)) conflict();
      return item.binding;
    },
    selectedTaskBundle(owner, selected) {
      const row = revision(owner, selected.revision_id), bundle = stored(row)?.bundle;
      if (!bundle) conflict();
      const active = JSON.parse(selected.binding_pins), proof = evidence(owner, active.approvedEvidenceId);
      const hooks = presentHooks(bundle.manifest);
      if (!hooks.includes(selected.hook_id) || selected.owner_id !== owner || json(active) !== json(bundlePins(bundle, selected.hook_id, proof.id))
        || hooks.some(hook => {
        const live = selection(owner, hook);
        return live.revision_id !== row.id || live.binding_pins !== json(bundlePins(bundle, hook, proof.id))
          || hook === selected.hook_id && live.generation !== selected.generation;
      })
          || !db.prepare(`SELECT 1 FROM extension_approvals a JOIN extension_revision_links l ON l.owner_id=a.owner_id AND l.revision_id=a.revision_id
            JOIN extensions e ON e.owner_id=l.owner_id AND e.id=l.extension_id
            WHERE a.owner_id=? AND a.revision_id=? AND a.evidence_id=? AND e.deleted_at IS NULL`).get(owner, row.id, proof.id)
          || !passing(row, proof, bundle)) conflict();
      return bundle;
    },
    pinnedTaskBundle(event) {
      const { owner_id: owner, revision_id: id, item_id: item, hook_id: hook } = event;
      const row = revision(owner, id, item), bundle = stored(row)?.bundle, pins = JSON.parse(event.pins);
      if (!bundle?.bindings[hook] || event.revoked_at !== null || draft(owner, item).deleted_at !== null) conflict();
      const proof = evidence(owner, pins.approvedEvidenceId, item);
      const exact = bundlePins(bundle, hook, proof.id);
      if (pins.completionPin === true && hook === 'TaskCreated' && exact.lifetimeCompletion) exact.completionPin = true;
      if (json(pins) !== json(exact) || !passing(row, proof, bundle)) conflict();
      return bundle;
    },
    completionBundlePins(event) {
      const saved = JSON.parse(event.pins);
      if (saved.format === PREPARED_MINI_APP) {
        const miniApp = api.pinnedPreparedEvent(event);
        if (!miniApp.bindings[TASK_HOOK] || !saved.lifetimeCompletion) conflict();
        return json(preparedPersonalPins(miniApp, TASK_HOOK, saved.approvedEvidenceId));
      }
      const bundle = api.pinnedTaskBundle(event);
      if (!bundle.bindings[TASK_HOOK]) conflict();
      return json(bundlePins(bundle, TASK_HOOK, JSON.parse(event.pins).approvedEvidenceId));
    },
    completionAdmission(owner, anchor) {
      const bundle = api.selectedTaskBundle(owner, anchor);
      if (bundle.bindings.TaskCreated && anchor.hook_id !== 'TaskCreated') conflict();
      const selected = selection(owner, TASK_HOOK);
      return { revisionId: selected.revision_id, generation: selected.generation, pins: selected.binding_pins };
    },
    preparedCompletionAdmission(owner, anchor) {
      const { revision_id: id, extension_id: item } = anchor;
      const selected = selection(owner, TASK_HOOK);
      const pins = JSON.parse(anchor.binding_pins);
      const miniApp = api.pinnedPreparedEvent({ owner_id: owner, revision_id: id, item_id: item, hook_id: TASK_CREATED,
        pins: anchor.binding_pins, revoked_at: null });
      if (!pins.lifetimeCompletion) return null;
      if (selected.revision_id !== id || json(preparedPersonalPins(miniApp, TASK_HOOK, pins.approvedEvidenceId)) !== selected.binding_pins) conflict();
      return { revisionId: id, generation: selected.generation, pins: selected.binding_pins };
    },
    pinnedPreparedEvent(event) {
      const { owner_id: owner, revision_id: id, item_id: item, hook_id: hook } = event;
      const row = revision(owner, id, item), miniApp = stored(row)?.miniApp, pins = JSON.parse(event.pins);
      draft(owner, item);
      if (!miniApp?.bindings[hook] || event.revoked_at !== null) conflict();
      const proof = evidence(owner, pins.approvedEvidenceId, item);
      const expected = preparedPersonalPins(miniApp, hook, proof.id);
      if (hook === TASK_CREATED && expected.lifetimeCompletion && pins.completionPin === true) expected.completionPin = true;
      if (json(expected) !== event.pins || !passing(row, proof)
          || !db.prepare('SELECT 1 FROM extension_approvals WHERE owner_id=? AND revision_id=? AND evidence_id=?').get(owner, id, proof.id)) conflict();
      return miniApp;
    },
    sharedCompletionBinding(event) {
      const { owner_id: owner, revision_id: id, item_id: item } = event;
      const row = revision(owner, id, item), storedItem = stored(row), pins = JSON.parse(event.pins);
      const proof = pins.approvedEvidenceId && evidence(owner, pins.approvedEvidenceId, item);
      if (draft(owner, item).hook_id !== TASK_HOOK || event.hook_id !== TASK_HOOK || event.revoked_at !== null
          || !storedItem?.binding || json(pins) !== json({ ...storedItem.pins, approvedEvidenceId: proof?.id })
          || !passing(row, proof, storedItem.binding)) conflict();
      return storedItem.binding;
    },
  };
  return api;
}
