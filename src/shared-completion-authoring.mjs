import { randomUUID } from 'node:crypto';
import { AppError, taskService, transaction } from './data.mjs';
import { BEFORE_CREATE, BEFORE_COMPLETE, TASK_CREATED, TASK_HOOK, digest, json, withRuntimePackageCheck } from './extension-catalog.mjs';
import { UNNAMED, ruleName } from './extension-lifecycle.mjs';
import { completionReportBound, readCompletionManifest,
  SAME_PROJECT, SHARED_CHECK, CREATED_CHECK, COMPLETED_UPDATE_CHECK, COMPLETION_GATE_CHECK, OWNED_CREATED_CHECK, OWNED_COMPLETED_CHECK,
  OWNED_CREATED_UPDATE_CHECK, OWNED_COMPLETED_UPDATE_CHECK,
  EXACT_CREATED_CHECK, EXACT_COMPLETED_CHECK, OWNED_GUARD_CHECK,
  EXACT_CREATED_CREATE_CHECK, EXACT_COMPLETED_CREATE_CHECK,
  EXACT_CREATED_LOOKUP_UPDATE_CHECK, EXACT_COMPLETED_LOOKUP_UPDATE_CHECK,
  guardCheck, ownedProjectCheck, hasLookupCases, sourceExpectation, SHARED_MANIFEST, sharedHook } from './shared-completion-contract.mjs';
import { COMPOSED_MANIFEST, TEAM_GATE_MANIFEST, isTaskBundle,
  bundleDescriptionOptions, allHooks, presentHooks, harnessFor, readTaskBundle, readTeamSequencePlan,
  readTeamBusinessPlan, orderedTeamCheck } from './shared-task-bundle.mjs';
import { TEAM_SEQUENCE_CHECK } from './team-sequence-proof.mjs';
import { TEAM_CORE_BUSINESS_CHECK, teamBusinessCheck } from './team-business-proof.mjs';
import { projectAccess, teamCreateSelection, teamProjectService } from './team-native.mjs';
import { taskRuleDescription } from './task-rule-description.mjs';
import { PREPARED_MINI_APP, validateScopedOperations } from './mini-app-preparation.mjs';
import { completeNativeExamples } from './mini-app-native-check.mjs';
import { comparePersonalReviewCollections, evaluatePersonalReviewPresentation, personalCollectionPresentation, PERSONAL_REVIEW,
  preparePersonalReview, reviewProjectPresentation, validPersonalReviewResult } from './personal-review.mjs';
import { taskViewDisplaySemantics } from './host-semantics.mjs';
import { currentReviewSettings, proposalPreparationMatches } from './preparation-packet.mjs';
import { authorizedSelectionHook, canPrepareWith, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';

import { savedReceipt } from '@keir/authoring/verification';

const definitionId = 'daymark.shared-completion-authoring/1';
export const NO_PROPOSAL_MESSAGE = 'Daymark couldn’t prepare a proposal. No draft was saved by this request.';
const hash = proposal => digest(json(proposal));
const conflict = () => new AppError(409, 'The saved offer, draft or access changed. Read it before continuing.');
const empty = status => ({ status, revisionId: null, draftVersion: null, evidenceId: null, passed: null, eligible: null });
const settled = result => result.status === 'PREPARING' ? empty('UNSAVED') : result;
const labels = {
  UNSAVED: 'No draft was saved.',
  SAVED_UNCHECKED: 'The draft was saved. Its example checks are unavailable.',
  CHECK_FAILED: 'The draft was saved, but its examples did not pass.',
  CHECK_INCONCLUSIVE: 'The draft was saved, but some example outcomes could not be verified.',
  UNKNOWN: 'Daymark could not verify whether a draft was saved. Read saved state; do not repeat this confirmation.',
};
function appendOutcome(append, row, { confirmationDigest, offerMessageId }, result) {
  const text = labels[result.status] ?? (result.eligible
    ? 'The draft was saved and checked. It is not approved or turned on.'
    : 'The examples passed, but the draft is not eligible for approval.');
  append(row, `${row.run_id}-confirm`, 'host', text, { offerDigest: confirmationDigest, ...result, ...(offerMessageId && { offerMessageId }) });
}

// What a person can act on. Compiler codes and source positions stay in the private saved state.
function offerProblem(code, inUse) {
  const problem = (reason, next) => ({ reason, next });
  switch (code) {
    case 'BASE_MODEL_UNSUPPORTED': return problem('The new rule would run at different points than the saved rule it changes.',
      inUse ? 'Turn off the rule in use, then start a new discussion for the different rule.' : 'Ask for a change that keeps when the saved rule runs.');
    case 'EXAMPLES_FAILED': return problem('The results didn’t match the examples.', 'Check what should happen in the example before trying again.');
    case 'EXAMPLES_INCOMPLETE': return { reason: 'Daymark couldn’t verify the proposal.' };
    case 'EXAMPLES_UNAVAILABLE': return problem('Daymark couldn’t finish checking the proposal.',
      'Give one example of what should happen and what should stay the same.');
    case 'PROJECT_UNAVAILABLE': return problem('The proposal names a Personal project Daymark couldn’t verify.', 'Use the exact name of an available Personal project.');
    case 'LINK_UNAVAILABLE': return problem('Daymark couldn’t check that one step leads to the next.',
      'Describe what the first step changes and what the next step should do if that change didn’t happen.');
    case 'REPAIR_CHANGED_CANDIDATE': return problem('Daymark couldn’t check a revised version of the rule.',
      'Describe what each step should do and which steps need to depend on each other.');
    case 'CAPABILITY_UNAVAILABLE': case 'MODEL_NOT_AVAILABLE': case 'OPERATION_NOT_AVAILABLE': return problem('The rule needs something Daymark can’t do.', 'Ask what a rule can do here, then change the request.');
    case 'CANDIDATE_TOO_LARGE': return problem('The rule and its examples were too large.', 'Ask for a smaller rule.');
    default: return { reason: 'The proposal didn’t pass Daymark’s checks.' };
  }
}

export function sharedCompletionAuthoring({ db, lifecycle, teamCapability, live, assertLease, fault, preparationAdapter, preparationPacket, preparationFor = () => preparationPacket }) {
  const previews = new Map(), settingsDecisions = new Map(), tasks = taskService(db);
  const target = key => {
    const parts = typeof key === 'string' && /^(PERSONAL|TEAM):([A-Za-z0-9_-]{1,128})$/.exec(key);
    if (!parts) throw new AppError(400, 'Open an exact customization target.');
    return { scope: parts[1], id: parts[2] };
  };
  const access = (actor, key, lease) => {
    assertLease(lease);
    const { scope, id } = target(key);
    if (scope === 'PERSONAL') lifecycle.assertSharedStudio(actor, id);
    else if (projectAccess(db, actor, id, true).mode !== 'TEAM') throw new AppError(404, 'Open a Team project.');
  };
  const allowsDiscussions = (actor, key) => {
    const { scope, id } = target(key);
    return scope === 'TEAM' || lifecycle.isReview(actor, id);
  };
  const memberNames = (actor, { scope, id }) => scope === 'TEAM'
    ? new Map(teamProjectService(db).members(actor, id).members.map(({ id, name }) => [id, name])) : new Map();
  // A saved rule can still name a Personal project that was deleted. It stays readable, but nothing runs there.
  function savedProjectName(actor, id, mode) {
    if (mode === 'TEAM' && projectAccess(db, actor, id).mode !== mode) throw conflict();
    const row = db.prepare('SELECT CAST(name AS BLOB) name,deleted_at FROM projects WHERE id=? AND mode=? AND (mode=\'TEAM\' OR owner_id=?)').get(id, mode, actor);
    if (!row) throw conflict();
    return Buffer.from(row.name).toString('utf8') + (row.deleted_at === null ? '' : ' (deleted)');
  }
  function personalProject(actor, id) {
    return { name: savedProjectName(actor, id, 'PERSONAL'), ref: id };
  }
  function taskResult(result, person, ownedLabel) {
    if (!result) return null;
    if (Object.hasOwn(result, 'decision')) return { decision: result.decision, message: result.message };
    const field = sourceExpectation(result);
    if (field) return { [field]: result[field] };
    const { title, dueAt, linked, assigneeId, project, notes, tags, priority } = result;
    return { title, dueAt, linked, assignee: person(assigneeId),
      ...(ownedLabel && { destination: ownedLabel(project), notes, tags, priority }),
      ...(project === SAME_PROJECT && { project, notes, tags, priority }) };
  }
  const teamBusinessFormat = harness => harness === COMPOSED_MANIFEST || harness === TEAM_GATE_MANIFEST;
  // Only callers with a validated ordered plan supply the /12 qualification.
  function presentation(actor, key, description, cases = [], harness, qualification, wideParent = false) {
    if (isTaskBundle(harness)) {
      const hooks = allHooks.filter(hook => Object.hasOwn(description, hook));
      const wide = qualification === TEAM_CORE_BUSINESS_CHECK && teamBusinessFormat(harness)
        && target(key).scope === 'TEAM';
      const stages = hooks.map(hook => {
        const rule = description[hook];
        const check = rule.ownedReads ? OWNED_GUARD_CHECK
          : rule.lookupUpdate ? hook === TASK_CREATED ? EXACT_CREATED_LOOKUP_UPDATE_CHECK : EXACT_COMPLETED_LOOKUP_UPDATE_CHECK
          : rule.exactCreate ? hook === TASK_CREATED ? EXACT_CREATED_CREATE_CHECK : EXACT_COMPLETED_CREATE_CHECK
          : rule.exactUpdate ? hook === TASK_CREATED ? EXACT_CREATED_CHECK : EXACT_COMPLETED_CHECK
          : rule.ownedUpdate ? hook === TASK_CREATED ? OWNED_CREATED_UPDATE_CHECK : OWNED_COMPLETED_UPDATE_CHECK
          : rule.ownedProjects ? hook === TASK_CREATED ? OWNED_CREATED_CHECK : OWNED_COMPLETED_CHECK
          : rule.completedUpdate ? COMPLETED_UPDATE_CHECK : harnessFor(hook);
        return presentation(actor, key, rule, cases[hook], check, undefined, wide && (hook === TASK_CREATED || hook === TASK_HOOK));
      });
      if (!stages.every(Boolean) || !wide && Buffer.byteLength(json(stages)) > 24000) return null;
      if (stages[0]?.guard && hooks.length > 1) stages[0].guard.bundle = true;
      const behavior = { stages, ...([COMPOSED_MANIFEST, TEAM_GATE_MANIFEST].includes(harness) && { stageHooks: hooks }) };
      return wide && Buffer.byteLength(json(behavior)) > 32768 ? null : behavior;
    }
    if (description?.coverage !== 'complete') return null;
    const selected = target(key), members = memberNames(actor, selected);
    const owned = ownedProjectCheck(harness);
    const ownedLabel = owned ? id => personalProject(actor, id) : undefined;
    const taskLabel = id => {
      const task = db.prepare('SELECT project_id FROM tasks WHERE id=?').get(id);
      if (selected.scope !== 'PERSONAL' || !task) throw conflict();
      return personalProject(actor, task.project_id);
    };
    const referenceExamples = rows => rows?.map(({ projectId, ...task }) => ({ ...task, project: personalProject(actor, projectId) }));
    if (owned && selected.scope !== 'PERSONAL') return null;
    if (harness === COMPLETION_GATE_CHECK) {
      if (selected.scope !== 'TEAM' || cases.some(c => c.projectId !== selected.id)) return null;
      const { gate } = description;
      const name = Buffer.from(db.prepare('SELECT CAST(name AS BLOB) name FROM projects WHERE id=?').get(selected.id).name).toString('utf8');
      const label = condition => 'op' in condition ? { ...condition, children: condition.children.map(label) }
        : condition.field !== 'projectId' ? condition
        : { field: 'project', value: condition.value === selected.id ? name : null };
      return { gate: { ...gate, when: label(gate.when), examples: cases.map(({ projectId, ...c }) => c) } };
    }
    if (guardCheck(harness)) {
       const { conditions, when, message } = description.guard;
      const showProjectRef = selected.scope === 'PERSONAL' && conditions.some(c => c.field === 'projectId');
      const label = id => {
        if (selected.scope === 'TEAM' && id !== selected.id) throw conflict();
        return { name: savedProjectName(actor, id, selected.scope), ...(showProjectRef && { projectRef: id }) };
      };
      try {
        const lookup = conditions.some(c => c.field === 'openMatch');
         const guard = { team: selected.scope === 'TEAM', message, ...(when && { when }),
          conditions: conditions.map(c => {
            if (c.taskId) return { ...c, referenceProject: taskLabel(c.taskId) };
            if (c.field === 'openMatch' && c.projectId) return { ...c, lookupProject: personalProject(actor, c.projectId) };
            if (c.field !== 'projectId') return c;
            const { name, ...ref } = label(c.value);
            return { ...c, value: name, ...ref };
          }),
          examples: cases.map(({ projectId, id, openTitles, openProjects, referenceTasks, ...c }) => {
            const { name, ...ref } = label(projectId);
            return { ...c, project: name, ...ref, ...(lookup && !openProjects && { openTitles: openTitles ?? [] }),
              ...(openProjects && { openProjects: openProjects.map(({ projectId, titles }) => ({ ...personalProject(actor, projectId), titles })) }),
              ...(referenceTasks && { referenceTasks: referenceExamples(referenceTasks) }) };
          }) };
        return Buffer.byteLength(json(guard)) <= 16384 ? { guard } : null;
      } catch { return null; }
    }
    const person = id => id === null ? null : members.get(id);
    const conditions = [];
    for (const { field, value, title, projectId, taskId, negated } of description.conditions) {
      if (taskId) {
        try { conditions.push({ field, value: value ?? null, taskId, referenceProject: taskLabel(taskId), ...(negated && { negated }) }); }
        catch { return null; }
        continue;
      }
      if (field === 'noOpenMatch' || field === 'openMatch') {
        if (!hasLookupCases(harness)) return null;
        try { conditions.push({ field, value: title, ...(owned && projectId && { lookupProject: ownedLabel(projectId) }) }); }
        catch { return null; }
        continue;
      }
      let label = value;
      if (field === 'projectId') {
        try {
          if (owned) {
            conditions.push({ field, value: null, sourceProject: ownedLabel(value) });
            continue;
          }
          if (selected.scope === 'TEAM' && value !== selected.id) return null;
          label = savedProjectName(actor, value, selected.scope);
        } catch { return null; }
      }
       conditions.push({ field, value: label ?? null, ...(negated && { negated }) });
    }
    const fields = description.action?.fields ?? {};
    const full = harness === SHARED_CHECK || hasLookupCases(harness);
    const update = description.action?.capability === 'tasks.update';
    const createdUpdate = update && [CREATED_CHECK, OWNED_CREATED_UPDATE_CHECK, EXACT_CREATED_CHECK, EXACT_CREATED_LOOKUP_UPDATE_CHECK].includes(harness);
    const completedUpdate = update && [COMPLETED_UPDATE_CHECK, OWNED_COMPLETED_UPDATE_CHECK, EXACT_COMPLETED_CHECK, EXACT_COMPLETED_LOOKUP_UPDATE_CHECK].includes(harness);
    const combinedUpdate = createdUpdate || completedUpdate;
    const updateField = update ? combinedUpdate ? 'sourceAfter' : fields.addTag ? 'sourceTags' : fields.dueAt ? 'sourceDueAt' : 'sourcePriority' : null;
    if (!full && (fields.notes || fields.tags || fields.priority)) return null;
    const assignee = person(fields.assigneeId?.value ?? null);
    if (assignee === undefined || cases.some(c => (combinedUpdate || updateField === 'sourceDueAt') && !Object.hasOwn(c, 'sourceDueAt')
      || c.expect && (updateField !== sourceExpectation(c.expect) || !update && person(c.expect.assigneeId) === undefined))) return null;
    const lookup = conditions.find(c => c.field === 'noOpenMatch' || c.field === 'openMatch');
    let examples, destination;
    try {
      if (owned && !update) {
        if (!fields.projectId || description.action?.capability !== 'tasks.create') return null;
        destination = fields.projectId.kind === 'literal' ? ownedLabel(fields.projectId.value) : null;
      }
      examples = cases.map(({ title, tags, occurredAt, expect, priority, openTitles, openProjects, sourceDueAt, projectId, referenceTasks }) => {
        if (owned) {
          const target = destination?.ref ?? projectId, lookupId = lookup?.lookupProject?.ref ?? projectId;
          if (!openProjects.some(p => p.projectId === target) || lookup && !openProjects.some(p => p.projectId === lookupId)
              || !update && expect && expect.project !== target) throw conflict();
        }
        let project;
        if (projectId !== undefined) {
          if (selected.scope === 'TEAM' && projectId !== selected.id) throw conflict();
          project = savedProjectName(actor, projectId, selected.scope);
        }
        return { title, tags, occurredAt, priority, sourceDueAt, ...(project !== undefined && { project, projectRef: projectId }),
          ...(referenceTasks && { referenceTasks: referenceExamples(referenceTasks) }),
          ...(owned ? { openProjects: openProjects.map(({ projectId, titles }) => ({ ...ownedLabel(projectId), titles })) }
            : lookup && { openTitles }), expected: taskResult(expect, person, ownedLabel) };
      });
    } catch { return null; }
    const value = { conditions, ...(description.when && { when: description.when }),
      title: fields.title ?? null, due: fields.dueAt ?? null, linked: !!fields.parentTaskId, assignee, examples,
      ...([CREATED_CHECK, OWNED_CREATED_CHECK, OWNED_CREATED_UPDATE_CHECK, EXACT_CREATED_CHECK, EXACT_CREATED_CREATE_CHECK,
        EXACT_CREATED_LOOKUP_UPDATE_CHECK].includes(harness) && { afterCreate: true }),
      ...(owned && { ownedProjects: true, destination }),
       ...(combinedUpdate ? { ...(createdUpdate ? { createdUpdate: true } : { completedUpdate: true }),
         sourceTag: fields.addTag?.value, sourceDue: fields.dueAt, sourcePriority: fields.priority?.value }
         : update && (fields.addTag ? { sourceTag: fields.addTag.value }
        : fields.dueAt ? { sourceDue: fields.dueAt } : { sourcePriority: fields.priority.value })),
      ...(description.action && !update && full && { fields: { notes: fields.notes?.value ?? '',
        tags: fields.tags?.value ?? [], priority: fields.priority?.kind === 'taskField' ? null : fields.priority?.value ?? 'normal' } }),
      ...(description.readsCompletedTask && { readsCompletedTask: true }) };
    // Omit compiler step identifiers and scope-only IDs from the ordinary view.
    for (const field of ['title', 'due']) if (value[field]?.step) {
      const { step, ...display } = value[field]; value[field] = display;
    }
    return wideParent || Buffer.byteLength(json(value)) <= 16384 ? value : null;
  }
  function orderedOfferPlan(key, proposal) {
    if (proposal.target !== key || target(key).scope !== 'TEAM' || !proposal.offer?.bindings) return null;
    if (teamBusinessCheck(proposal.qualification)) return teamBusinessFormat(proposal.harness)
       ? readTeamBusinessPlan(proposal.orderedSequence, proposal.offer.bindings,
         proposal.description?.[BEFORE_COMPLETE]?.gate?.linked, proposal.qualification) : null;
    return proposal.harness === TEAM_GATE_MANIFEST && proposal.qualification === TEAM_SEQUENCE_CHECK
      ? readTeamSequencePlan(proposal.orderedSequence, proposal.offer.bindings) : null;
  }
  const offerPresentation = (actor, key, proposal, plan) =>
    presentation(actor, key, proposal.description, proposal.offer?.cases, proposal.harness, plan ? proposal.qualification : undefined);
  const savedPresentation = (actor, key, saved) =>
    presentation(actor, key, saved.description, saved.cases, saved.harness, saved.bundle?.manifest.harness);
  function orderedExamples(actor, key, plan) {
    const names = memberNames(actor, target(key));
    return plan.cases.map(({ name, actors, actions }) => {
      const people = new Map(actors.map(({ id, userId, role }) => [id, { name: names.get(userId) ?? 'Unavailable teammate', role }]));
      return { name, actions: actions.map(({ op, actor, ref, title, priority, tags, notes, dueAt, occurredAt, hook, expect, effect }) => ({
        op, person: people.get(actor), ref, title, priority, tags, notes, dueAt, occurredAt, hook,
        expect: { ...expect, ...(expect.childAssigneeId && { childAssigneeId: names.get(expect.childAssigneeId) ?? 'Unavailable teammate' }) },
        ...(effect && { effect: { ...effect, ...(effect.assigneeId && { assigneeId: names.get(effect.assigneeId) ?? 'Unavailable teammate' }) } }),
      })) };
    });
  }
  // Only for the comparison on screen. Neither saved review is replaced.
  function comparison(scope, proposal, catalog, selected) {
    try {
      const prior = preparationAdapter.readPrior(scope, selected?.id);
      if (!prior?.programs || !selected && prior.draftVersion !== proposal.base.draftVersion) return null;
      const version = selected ? selected.version : prior.draftVersion;
      if (version === null) return null;
      if (proposal.source.view?.entrypoint === PERSONAL_REVIEW) {
        const rules = currentPersonalReview(scope, prior, reviewProjectPresentation(db, scope.actor, prior).labels);
        return rules ? { version, rules } : null;
      }
       const preparationPacket = preparationFor(scope);
       const { entries, semantics, problem } = preparationPacket.readHostSemantics(preparationAdapter.semantics(scope), catalog);
       if (problem || !semantics) return null;
       const names = preparationAdapter.names?.(scope);
       const describe = ({ programs, view }) => preparationPacket.reviewPrograms(programs, entries, semantics, names, view).rules;
       const current = describe(proposal.source);
      if (!current || json(current) !== json(proposal.source.review.rules)) return null;
       const rules = describe(prior);
       return rules ? { version, rules } : null;
    } catch { return null; }
  }
  function confirmableOffer(actor, key, lease, row, proposal, compare = false) {
    if (row.status !== 'AWAITING_USER' || row.cancel_requested || proposal?.target !== key) return null;
    const prior = JSON.parse(row.state);
    // Earlier offers belong to a session that ended with the previous app. They stay readable as history.
    // Nobody can confirm a proposal without the review of what it does.
    if (proposal.kind !== PREPARED_MINI_APP || !proposal.source?.review) return null;
    const { base } = proposal;
    if (prior.sessionId !== lease.sessionId || prior.targetKey !== key || json(prior.base) !== json(base)) return null;
    const authorize = () => { access(actor, key, lease); return actor; };
    const legacyPrepared = target(key).scope === 'PERSONAL' && !Object.hasOwn(base, 'hookSelections');
    let current = authoringBase(actor, key, authorize, true);
    let offered = base;
    if (base.fresh) current.fresh = true; // The confirmed proposal keeps the start it was prepared from; every version is still compared.
    if (legacyPrepared) delete current.hookSelections;
    else if (current.hookSelections && base.hookSelections) {
      const project = ({ hookSelections, generation, selectionRevisionId, selectionPinsDigest, ...draft }) => ({
        ...draft, hookSelections: Object.fromEntries(proposal.source.programs.map(({ entrypoint }) => [entrypoint, hookSelections[entrypoint]])),
      });
      offered = project(base);
      current = project(current);
    }
    if (!canPrepareWith(preparationAdapter) || proposal.hostId !== preparationAdapter.id
        || json(current) !== json(offered)) return null;
    const scope = { actor, target: key, authorize, legacyPrepared };
     let comparisonRules, liveComparison;
    try {
       const preparationPacket = preparationFor(scope);
       if (!preparationPacket || preparationPacket.reviewDependencies && !proposalPreparationMatches(preparationPacket, proposal.source)) return null;
       let catalog = readAuthoringCatalog(preparationAdapter, scope);
       let isolation = preparationAdapter.isolation(scope);
       if (!proposal.hostId && target(key).scope === 'TEAM' && proposal.isolationDigest !== digest(json(isolation))) {
         isolation = preparationAdapter.isolation({ ...scope, legacyPrepared: true });
         catalog = readAuthoringCatalog(preparationAdapter, { ...scope, legacyPrepared: true });
       }
      if (!isolation || proposal.snapshot !== digest(catalog)
          || proposal.hostId && !proposal.isolationDigest
          || proposal.isolationDigest && proposal.isolationDigest !== digest(json(isolation))) return null;
      const { entries } = JSON.parse(catalog);
       if (proposal.recoveryId || preparationPacket.reviewDependencies) {
        const { semantics, problem } = preparationPacket.readHostSemantics(preparationAdapter.semantics?.(scope) ?? null, entries);
        if (problem || proposal.source.semantics?.digest !== (semantics ? hash(semantics) : undefined)) return null;
      }
      if (!proposal.source.programs.every(({ model, entrypoint }) =>
        resolvePublishedDefinition(preparationAdapter, scope, entries, model, entrypoint))) return null;
      validateScopedOperations(proposal.source.cases, isolation, entries);
       preparationAdapter.validatePlan({ ...scope, programs: proposal.source.programs, cases: proposal.source.cases, view: proposal.source.view, base });
      if (prior.edit?.kind === 'live') {
        const { view } = lifecycleView(actor, key, lease);
        if (view.editVersions.live !== prior.edit.id) return null;
        if (compare) comparisonRules = comparison(scope, proposal, entries, { id: prior.edit.id, version: view.on ? view.draftVersion
          : view.activeTeam?.status === 'on' ? view.activeTeam.version : view.earlierPersonal?.version ?? null });
        } else if (compare && (prior.edit?.kind === 'proposal'
            || prior.edit?.kind === 'draft' && proposal.source.view?.entrypoint === PERSONAL_REVIEW)) {
          if (prior.edit.kind === 'draft') comparisonRules = comparison(scope, proposal, entries);
         liveComparison = null;
         try {
           const { view, liveUnavailable } = lifecycleView(actor, key, lease);
           const id = view.editVersions.live;
           const version = view.on ? view.draftVersion
             : view.activeTeam?.status === 'on' ? view.activeTeam.version : view.earlierPersonal?.version ?? null;
           const rules = !liveUnavailable && id && comparison(scope, proposal, entries, { id, version });
           if (rules?.rules.length && proposal.source.review.rules?.length) liveComparison = { revisionId: id, ...rules };
         } catch { /* The optional Live comparison cannot affect the proposal. */ }
       } else if (compare && base.revisionId && !base.fresh) comparisonRules = comparison(scope, proposal, entries);
    } catch { return null; }
     const behavior = miniAppPresentation(actor, key, proposal.source);
     if (comparisonRules !== undefined) behavior.miniApp.comparison = comparisonRules;
     if (liveComparison !== undefined) behavior.miniApp.liveComparison = liveComparison;
    return behavior;
  }
  function revision(actor, key, state, authorize) {
    const { scope, id } = target(key), team = scope === 'TEAM';
    const rev = state.draft, revisionId = team ? rev?.revisionId : rev?.id;
    const identity = team ? rev?.manifest : rev?.pins;
    if (!revisionId || identity?.format !== SHARED_MANIFEST && !isTaskBundle(identity?.format)) return null;
    try {
      if (isTaskBundle(identity.format)) {
        const bundle = team ? (() => {
          const saved = teamCapability.source(actor, id, revisionId, authorize);
          const artifacts = Object.fromEntries(presentHooks(identity).map(hook => [hook, Buffer.from(saved.artifacts[identity.hooks[hook].artifactDigest])]));
           return readTaskBundle(scope, id, saved.sourceBundle.sources, artifacts, saved.sourceBundle.cases, identity,
             undefined, undefined, saved.sourceBundle.orderedSequence);
        })() : lifecycle.taskBundleSource(actor, revisionId, id);
        const hooks = presentHooks(bundle.manifest);
        const description = Object.fromEntries(hooks.map(hook => {
          const { artifact, host } = bundle.bindings[hook];
            const policy = bundle.sequence ? { ...bundle.manifest, harness: bundle.sequence.hookCheck } : bundle.manifest;
            return [hook, taskRuleDescription(JSON.parse(artifact), host, bundleDescriptionOptions(policy))];
        }));
        return { bundle, cases: Object.fromEntries(hooks.map(hook => [hook, bundle.bindings[hook].cases])),
           description, harness: bundle.manifest.format };
      }
      const saved = team ? teamCapability.source(actor, id, revisionId, authorize) : lifecycle.source(actor, revisionId, id);
      const manifest = team ? saved.manifest : saved.pins, cases = team ? saved.sourceBundle.cases : saved.cases;
      const artifact = Buffer.from(team ? saved.artifacts[manifest.hooks[sharedHook(manifest)].artifactDigest] : saved.artifact);
      const binding = readCompletionManifest(scope, team ? id : actor, manifest, team ? saved.sourceBundle.source : saved.source, artifact, cases);
      return { binding, cases, harness: binding.harness, description: taskRuleDescription(JSON.parse(binding.artifact), binding.host) };
    } catch { return null; }
  }
  function currentPersonalReview(scope, source, labels) {
    try {
      const packet = preparationFor(scope);
      const reviewScope = { ...scope, retainedReview: source.params === undefined,
        rankedReview: source.programs.some(({ source }) => JSON.parse(source).language === 'keir/5') };
      const declarations = JSON.parse(readAuthoringCatalog(preparationAdapter, reviewScope)).entries;
      const { entries, semantics, problem } = packet.readHostSemantics(preparationAdapter.semantics(reviewScope), declarations);
      if (problem || !semantics) return null;
       return packet.reviewPrograms(source.programs, entries, taskViewDisplaySemantics(semantics), { ProjectId: labels }, source.view).rules ?? null;
    } catch { return null; }
  }
   function miniAppPresentation(actor, key, source, report, projects) {
    // Another host may have made this customization. Its examples then keep their exact names.
    const scope = { actor, target: key, authorize: () => lifecycle.assertSharedStudio(actor, target(key).id) };
     let words = preparationAdapter?.exampleWords?.(scope), review = source.review;
     if (key.startsWith('TEAM:') && preparationAdapter?.tasks && !preparationAdapter.id && !source.parameters?.hostId && review?.dependencies) {
       review = { ...review, dependencies: review.dependencies.map(dependency => ({
         ...dependency, links: dependency.links.map(link => {
           const { declaration } = link;
           if (declaration.kind === 'causality' && declaration.from === 'tasks.create' && declaration.to === BEFORE_CREATE
               && (declaration.during === TASK_CREATED || declaration.during === TASK_HOOK)) return { ...link, display: {
             ...declaration,
             fact: 'The before-save rule also checks the task this rule tries to create.',
             sameObject: 'If it stops the save, the new task isn’t created.',
           } };
           if (declaration.kind !== 'visibility' || declaration.from !== 'tasks.create.parentTaskId'
               || declaration.to !== 'tasks.linkedTask.status' || declaration.during !== 'TaskCreated') return link;
           return { ...link, display: {
             fact: 'When someone tries to finish the original task, Daymark checks whether its linked task is still open or already complete.',
             sameObject: 'It checks the task linked to this one.',
             condition: 'Daymark successfully created the linked task.',
             holds: 'From creation, while both tasks exist.',
             otherwise: 'If Daymark can’t check the link, the original task stays open.',
           } };
         }),
       })) };
     }
    if (source.view?.entrypoint === PERSONAL_REVIEW) {
      projects ??= reviewProjectPresentation(db, actor, source);
      const rules = currentPersonalReview(scope, source, projects.labels);
      review = rules?.length && review ? { ...review, rules } : null;
      if (words) words = { ...words, values: { ...words.values, projectId: projects.labels } };
    }
    const known = words && source.cases.every(({ actions }) => actions.every(({ operation }) => Object.hasOwn(words.operations, operation)));
    const name = ruleName(review?.rules);
    const settings = source.params && projects ? { excludedProjects: source.params.excludedProjects.map(id => projects.labels[id]),
      ...(source.params.terms && { criteria: { terms: source.params.terms, mode: source.params.mode, ignoreCase: source.params.ignoreCase } }),
    } : undefined;
    return { miniApp: { ...(known && { words }), ...(name && { name }), agreement: source.agreement, programs: source.programs, cases: source.cases,
        ...(source.view && { view: source.view }),
        ...(settings && { settings }),
       ...(review && { review }),
      ...(report && { observations: report.cases.map(({ rows }) => rows), outcomes: report.outcomes }) } };
  }
  function startsFresh(actor, key, authorize, explicitNew) {
    if (target(key).scope !== 'TEAM') return false;
    const { revisionId, selectionRevisionId, generation } = authoringBase(actor, key, authorize, true);
    return selectionRevisionId === null && (explicitNew || !!revisionId && generation > 0);
  }
  function authoringBase(actor, key, authorize, prepared = false) {
    authorize();
    const { scope, id } = target(key), team = scope === 'TEAM';
    if (prepared && !team) return { ...lifecycle.preparedDraftBase(actor, id), hookSelections: lifecycle.preparedSelections(actor, id) };
    const state = team ? teamCapability.state(actor, id, authorize) : lifecycle.state(actor, id, { includeHistory: false });
    return { revisionId: state.draft?.[team ? 'revisionId' : 'id'] ?? null, draftVersion: state.draftVersion,
      suiteDigest: (team ? state.draft?.manifest.caseDigest : state.suiteDigest) ?? null,
      generation: state.selection.generation,
      ...(prepared && { selectionRevisionId: state.selection.revisionId }) };
  }
  function reviewFence({ actor, key, input, lease, signal, current }) {
    access(actor, key, lease);
    signal?.throwIfAborted();
    const row = current(), view = row && JSON.parse(row.view);
    if (!row || row.run_id !== input.runId || row.version !== input.expectedVersion || view.confirmationDigest
        || !view.proposal || hash(view.proposal) !== input.offerDigest
        || !confirmableOffer(actor, key, lease, row, view.proposal)) throw conflict();
    return { row, view, proposal: view.proposal };
  }
  async function checkedSuggestion(context) {
    const { actor, key, signal } = context, entry = reviewFence(context);
    const { proposal } = entry;
    const authorize = () => {
      access(actor, key, context.lease);
      signal?.throwIfAborted();
      const latest = context.current();
      if (!latest || latest.version !== entry.row.version || latest.run_id !== entry.row.run_id
          || latest.status !== 'AWAITING_USER' || latest.cancel_requested
          || latest.state !== entry.row.state || latest.view !== entry.row.view) throw conflict();
      return actor;
    };
    return { ...await checkPreparedSuggestion(context, proposal, authorize, () => reviewFence(context)), entry };
  }
  async function checkPreparedSuggestion(context, proposal, authorize, revalidate, readSnapshot, before) {
    const { actor, key, signal } = context, { scope, id } = target(key);
    const nativeAuthorize = () => { access(actor, key, context.lease); signal?.throwIfAborted(); return actor; };
    const native = (scope === 'PERSONAL' ? lifecycle : teamCapability).prepareMiniApp(actor, id, proposal, nativeAuthorize, { signal });
    const binding = native.bundle.bindings[PERSONAL_REVIEW];
     const liveId = proposal.base.hookSelections?.[PERSONAL_REVIEW]?.revisionId;
     let currentView;
     if (binding && liveId) {
       try { currentView = lifecycle.personalReviewRevision(actor, id, liveId); }
       catch { /* A current view is needed only to compare results. */ }
     }
     const collection = !!(binding && (proposal.source.view.collection || currentView?.view));
     const snapshot = readSnapshot ?? (() => binding ? reviewSnapshot(actor, collection)
      : scope === 'TEAM' ? { project: projectAccess(db, actor, id, true).name } : null);
    before ??= snapshot();
    const scopeDigest = hash(before);
    const deadline = AbortSignal.timeout(15000), checkSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const report = await native.check(authorize, checkSignal);
    let results = null, matchesLive = false, comparisonComplete = true, comparedLive = false;
    let visibilityChanges = [], collectionChanges, reviewDeadline;
    if (binding) {
      const { artifact, host } = binding, { view, params } = proposal.source;
      const evaluate = preparePersonalReview(artifact, { model: host.dcmBytes, params, configDigest: native.bundle.configDigest });
      const clock = { nowMs: () => Math.floor(performance.now()) };
      reviewDeadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
      const assertSnapshot = () => { if (hash(snapshot()) !== scopeDigest) throw conflict(); };
      const options = { snapshot: before.tasks, authorize, assertCurrent: assertSnapshot, signal: checkSignal, deadline: reviewDeadline };
      let actual;
      if (collection && currentView) {
        const compared = await comparePersonalReviewCollections(options,
          { ...currentView, evaluate: preparePersonalReview(currentView.artifactBytes, currentView) },
          { view: view.collection ? view : undefined, sections: view.sections, evaluate });
        results = personalCollectionPresentation(before.tasks, { ...compared.right, definitive: compared.definitive });
        comparisonComplete = compared.definitive;
        if (comparisonComplete) {
          actual = personalCollectionPresentation(before.tasks, compared.left);
          collectionChanges = { ...compared.counts, unchanged: compared.rows.filter(row =>
            row.change === 'unchanged' && row.live === 'SHOWN' && row.draft === 'SHOWN').length };
        }
      } else results = await evaluatePersonalReviewPresentation({ ...options, view, evaluate });
      if (liveId && comparisonComplete && !results.truncated && !results.failed) {
        const live = currentView ?? lifecycle.personalReviewRevision(actor, id, liveId);
        const excluded = settings => [...(settings?.excludedProjects ?? [])].sort();
        if (actual || context.settings || json(excluded(params)) !== json(excluded(live.params))) {
          actual ??= await evaluatePersonalReviewPresentation({ ...options, sections: live.sections,
            evaluate: preparePersonalReview(live.artifactBytes, live) });
          comparisonComplete = !actual.failed && !actual.truncated;
          comparedLive = comparisonComplete;
           matchesLive = comparisonComplete && !collectionChanges?.newlyMatchedBelowCutoff && !collectionChanges?.noLongerMatches
             && json(actual.sections) === json(results.sections);
          if (comparisonComplete && !matchesLive) {
            const shown = result => new Map(result.sections.flatMap(({ label, tasks }) => tasks.map(task => [task.id, label])));
            const earlier = shown(actual), next = shown(results);
            visibilityChanges = before.tasks.tasks.flatMap(({ id, title, projectName }) =>
              earlier.has(id) === next.has(id) ? [] : [{ title, projectName, before: earlier.get(id) ?? null, after: next.get(id) ?? null }]);
          }
        }
      }
    }
    const assertCurrent = () => {
      authorize();
      revalidate();
      native.before();
      if (hash(snapshot()) !== scopeDigest) throw conflict();
    };
    const expired = () => {
      if (!reviewDeadline) return false;
      checkSignal.throwIfAborted();
      return reviewDeadline.clock.nowMs() >= reviewDeadline.expiresAtMs;
    };
    assertCurrent();
    const eligible = native.eligible(report) && proposal.source.review.gaps?.length === 0
      && comparisonComplete && (!results || !results.failed && !results.truncated) && !expired();
    const examples = report.cases.map(({ caseDigest, rows, invocations }) => ({ caseDigest, rows, invocations }));
    const material = hash({ scopeDigest, results, examples, outcomes: report.outcomes, executable: report.executableIdentity,
      comparedLive, matchesLive, visibilityChanges, collectionChanges, beforeWitness: proposal.beforeWitness });
    return { native, report, eligible, results, comparedLive, matchesLive, visibilityChanges, collectionChanges, material, assertCurrent, expired };
  }
   const reviewSnapshot = (actor, collection = false) => ({ tasks: tasks.personalReviewSnapshot(actor, { collection }),
    projects: db.prepare(`SELECT id,name FROM projects WHERE owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL ORDER BY id`).all(actor) });
  const previewKey = ({ actor, key, lease, settings }) => json([actor, key, lease.sessionId, !!settings]);
  function beginPreview(context) {
    access(context.actor, context.key, context.lease);
    const now = Date.now(), key = previewKey(context);
    for (const [id, preview] of previews) if (preview.expires <= now) previews.delete(id);
    if (!previews.has(key) && previews.size >= 64) previews.delete(previews.keys().next().value);
    const preview = { expires: now + 120000 };
    previews.set(key, preview);
    return preview;
  }
  function cachePreview(context, proof, pending) {
    const key = previewKey(context);
    if (previews.get(key) !== pending || pending.expires <= Date.now()) throw conflict();
    const expired = proof.expired();
    const eligible = proof.eligible && !expired;
    const collectionChanges = !expired && proof.collectionChanges;
    const visibilityChanges = expired ? [] : proof.visibilityChanges;
    const results = expired ? { ...proof.results, truncated: true } : proof.results;
    let token;
    if (eligible) {
      token = randomUUID();
      previews.set(key, { token, expires: Date.now() + 120000, input: context.input, material: proof.material });
    } else previews.delete(key);
    return { ...(token && { token }), eligible, canApply: eligible && allowsCombinedDecisions(),
      results, outcomes: proof.report.outcomes, observations: proof.report.cases.map(({ rows }) => rows),
      ...(context.settings ? { visibilityChanges, matchesLive: !expired && proof.matchesLive }
        : !expired && proof.comparedLive && !collectionChanges && { visibilityChanges }),
      ...(collectionChanges && { collectionChanges }) };
  }
  async function suggestionPreview(context) {
    const pending = beginPreview(context);
    return cachePreview(context, await checkedSuggestion(context), pending);
  }
  async function checkSettings(context) {
    const { actor, key, input, lease, signal } = context, { id } = target(key);
    const authorize = () => { access(actor, key, lease); signal?.throwIfAborted(); return actor; };
    authorize();
    const snapshot = () => reviewSnapshot(actor, true), before = snapshot();
    let proposal = await lifecycle.prepareReviewSettings(actor, id, input, authorize, signal);
    if (proposal.questions?.length === 0)
      proposal = await lifecycle.prepareReviewSettings(actor, id, { ...input, expectations: [] }, authorize, signal);
    if (proposal.questions) return proposal;
    return { ...await checkPreparedSuggestion(context, proposal, authorize, proposal.assertCurrent, snapshot, before), proposal };
  }
  async function settingsPreview(context) {
    context = { ...context, settings: true };
    const pending = beginPreview(context);
    const proof = await checkSettings(context);
    if (proof.questions) {
      const key = previewKey(context);
      if (previews.get(key) !== pending) throw conflict();
      previews.delete(key);
      return { status: 'QUESTIONS', ...proof };
     }
     const mismatches = proof.proposal.source.cases.flatMap((scenario, index) => scenario.expected.flatMap(({ step, facts }) => {
       const observed = proof.report.cases[index]?.rows.find(row => row.step === step);
        return observed?.state === 'KNOWN' && validPersonalReviewResult(observed.facts, facts.clientRank !== undefined) && json(facts) !== json(observed.facts)
         ? [{ expected: facts, observed: observed.facts }] : [];
     }));
      return { status: 'CHECKED', ...cachePreview(context, proof, pending), changed: proof.proposal.changed,
       sections: proof.proposal.source.view.sections, ...(mismatches.length && { mismatches }) };
  }
   const closedDecision = 'daymark.checked-decision/closed';
   function decisionReceipt(actor, key, operationId, expectedHash, discussionId) {
     const rows = db.prepare(`SELECT o.conversation_id,o.body_hash,c.state
       FROM authoring_operations o JOIN authoring_conversations c ON c.id=o.conversation_id AND c.owner_id=o.owner_id
       WHERE o.owner_id=? AND o.operation_id=? LIMIT 2`).all(actor, operationId);
     if (!rows.length) return null;
     const [row] = rows;
     const state = JSON.parse(row.state);
     if (rows.length !== 1 || state.targetKey !== key || (discussionId === undefined
       ? state.definitionId !== 'daymark.review-settings/1' : row.conversation_id !== discussionId)
       || expectedHash && row.body_hash !== expectedHash) throw conflict();
     if (row.body_hash === closedDecision || row.body_hash.startsWith(`${closedDecision}/`)) {
       const reason = row.body_hash.slice(closedDecision.length + 1);
       return { operationId, status: 'CLOSED', ...(reason && { reason }) };
     }
     const saved = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?')
       .get(row.conversation_id, actor, operationId);
     const receipt = saved && JSON.parse(saved.payload).decisionReceipt;
     if (!receipt || receipt.operationId !== operationId || !receipt.revisionId || typeof receipt.revisionId !== 'string'
         || !receipt.evidenceId || typeof receipt.evidenceId !== 'string'
         || typeof receipt.applied !== 'boolean' || (discussionId !== undefined && typeof receipt.offerDigest !== 'string')) throw conflict();
     return receipt;
   }
   function settingsReceipt({ actor, key, lease }, operationId, expectedHash) {
     access(actor, key, lease);
     if (!lifecycle.isReview(actor, target(key).id)) throw conflict();
     return decisionReceipt(actor, key, operationId, expectedHash);
   }
   function settleSettingsDecision(context, operationId) {
     return transaction(db, () => settingsReceipt(context, operationId)
       ?? recordSettingsDecision(context.actor, context.key, operationId, closedDecision, { operationId, status: 'CLOSED' }));
   }
  function commitChecked(proof, apply) {
    const revisionId = proof.native.save();
    const checked = proof.native.record(revisionId, proof.report);
    const decision = apply ? proof.native.activate(checked) : null;
    return { checked, decision };
  }
  function recordSettingsDecision(actor, key, operationId, bodyHash, receipt, beforeWitness) {
    const id = randomUUID(), runId = randomUUID(), now = Date.now();
    db.prepare(`INSERT INTO authoring_conversations
      (id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
      VALUES (?,?,?,1,?,'REVIEW_AVAILABLE',0,?,?,'[]','{}',?)`).run(id, actor, operationId, runId, now,
      json({ definitionId: 'daymark.review-settings/1', targetKey: key }), now);
    db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,1)').run(id, actor, operationId, bodyHash, runId);
     if (receipt.status !== 'CLOSED') db.prepare('INSERT INTO authoring_messages VALUES (?,?,1,?,?)').run(id, actor, operationId, json({
       decisionReceipt: receipt, ...(beforeWitness && { beforeWitness }),
     }));
    return receipt;
  }
  const allowsCombinedDecisions = () => preparationAdapter?.allowCombinedDecisions === true;
  function useSavedSettings(context) {
    const { actor, key, lease, input, signal } = context;
    const { operationId, ...identity } = input;
    const bodyHash = hash({ operationId, identity });
    const authorize = () => { access(actor, key, lease); signal?.throwIfAborted(); return actor; };
    return transaction(db, () => {
      authorize();
      const replay = settingsReceipt(context, operationId, bodyHash);
      if (replay) return replay;
      if (!allowsCombinedDecisions()) throw conflict();
      const decision = lifecycle.activateCheckedReview(actor, { extensionId: target(key).id, ...identity }, authorize);
      authorize();
      return recordSettingsDecision(actor, key, operationId, bodyHash, { operationId, ...decision, applied: true });
    });
  }
   async function applySettings(context, apply) {
     context = { ...context, settings: true };
     const { actor, key, input, lease, signal } = context, { operationId, token } = input;
     const bodyHash = hash({ apply, operationId, token });
     const replay = () => settingsReceipt(context, operationId, bodyHash);
     const identity = json([actor, operationId]);
     const cacheKey = previewKey(context);
     for (;;) {
       signal?.throwIfAborted();
       const receipt = replay();
       if (receipt) return receipt;
       const active = settingsDecisions.get(identity);
       if (!active) break;
       if (active.cacheKey !== cacheKey || active.bodyHash !== bodyHash) throw conflict();
       // Wait for SQLite to settle the decision, then recheck this request's own authority.
       const stopped = Promise.withResolvers();
       const abort = () => stopped.reject(signal.reason);
       signal?.addEventListener('abort', abort, { once: true });
       try { await Promise.race([active.done, stopped.promise]); }
       finally { signal?.removeEventListener('abort', abort); }
     }
     const { promise: done, resolve } = Promise.withResolvers();
     settingsDecisions.set(identity, { cacheKey, bodyHash, done });
     try { return await checkAndSaveSettings(context, apply, cacheKey, bodyHash, replay); }
     finally {
       settingsDecisions.delete(identity);
       resolve();
     }
   }
   async function checkAndSaveSettings(context, apply, cacheKey, bodyHash, replay) {
     const { actor, key, input, lease, signal } = context, { operationId, token } = input;
     const preview = previews.get(cacheKey);
     const matching = preview?.token === token ? preview : undefined;
     const ready = () => matching && preview.expires > Date.now() && previews.get(cacheKey) === preview;
     const close = () => {
       signal?.throwIfAborted();
       const current = matching && lifecycle.reviewSettingsBase(actor, target(key).id);
       const changed = current && (current.draftVersion !== matching.input.draftVersion
         || current.generation !== matching.input.generation);
       const reason = changed ? 'VIEW_CHANGED' : 'CHECK_OUTDATED';
       return recordSettingsDecision(actor, key, operationId, `${closedDecision}/${reason}`, { operationId, status: 'CLOSED', reason });
     };
     const prior = transaction(db, () => replay() ?? (!ready() ? close() : null));
     if (prior) return prior;
     if (apply && !allowsCombinedDecisions()) throw conflict();
    let proof;
    try {
      proof = await checkSettings({ ...context, input: preview.input });
    } catch (error) {
       // A concurrent copy can commit and replace the draft during verification.
       const existing = transaction(db, () => replay() ?? ([404, 409].includes(error.status) ? close() : null));
      if (existing) return existing;
      throw error;
    }
     const result = transaction(db, () => {
       const existing = replay();
       if (existing) return existing;
       if (!ready() || !proof.eligible || proof.material !== preview.material) return close();
       try { proof.assertCurrent(); }
       catch (error) { if ([404, 409].includes(error.status)) return close(); throw error; }
       if (proof.expired()) return close();
      const { checked, decision } = commitChecked(proof, apply);
      signal?.throwIfAborted();
      access(actor, key, lease);
      const receipt = { operationId, revisionId: checked.revisionId, draftVersion: checked.draftVersion,
        evidenceId: checked.evidenceId, applied: apply, ...decision };
      const witness = proof.proposal.beforeWitness && { ...proof.proposal.beforeWitness,
        after: { evidenceId: checked.evidenceId, configuration: proof.native.bundle.configDigest,
          executableIdentity: proof.report.executableIdentity } };
      return recordSettingsDecision(actor, key, operationId, bodyHash, receipt, witness);
    });
    if (previews.get(cacheKey) === preview) previews.delete(cacheKey);
    return result;
  }
   function suggestionReceipt({ actor, key, lease, current }, operationId, expectedHash) {
     access(actor, key, lease);
     const row = current();
     if (!row) throw conflict();
     return decisionReceipt(actor, key, operationId, expectedHash, row.id);
   }
   function closeSuggestionDecision(context, operationId, reason) {
     const row = context.current();
     db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)')
       .run(row.id, context.actor, operationId, reason ? `${closedDecision}/${reason}` : closedDecision, randomUUID(), row.version);
     return { operationId, status: 'CLOSED', ...(reason && { reason }) };
   }
   function settleSuggestionDecision(context, operationId) {
     return transaction(db, () => {
       const existing = suggestionReceipt(context, operationId);
       return existing ?? closeSuggestionDecision(context, operationId);
     });
   }
  async function applySuggestion(context, apply) {
    const { actor, key, lease, input, signal, current, append } = context;
    const { operationId, token, ...locator } = input;
    const bodyHash = hash({ apply, ...input });
    const replay = () => suggestionReceipt(context, operationId, bodyHash);
     const cacheKey = previewKey(context), preview = previews.get(cacheKey);
     const ready = () => preview?.token === token && preview.expires > Date.now()
       && previews.get(cacheKey) === preview && hash(preview.input) === hash(locator);
     const close = () => {
       signal?.throwIfAborted();
       const row = current();
       const changed = row.run_id !== locator.runId || row.version !== locator.expectedVersion
         || hash(JSON.parse(row.view).proposal ?? null) !== locator.offerDigest;
       return closeSuggestionDecision(context, operationId, changed ? 'SUGGESTION_CHANGED' : 'CHECK_OUTDATED');
     };
     const prior = transaction(db, () => replay() ?? (!ready() ? close() : null));
     if (prior) return prior;
     if (apply && !allowsCombinedDecisions()) throw conflict();
     let proof;
     try {
       proof = await checkedSuggestion({ ...context, input: locator });
     } catch (error) {
        const existing = transaction(db, () => replay() ?? (error.status === 409 ? close() : null));
       if (existing) return existing;
       throw error;
     }
    const receipt = transaction(db, () => {
      const existing = replay();
      if (existing) return existing;
       if (!ready() || !proof.eligible || proof.material !== preview.material) return close();
       try { proof.assertCurrent(); }
        catch (error) { if (error.status === 409) return close(); throw error; }
      const row = current(), offerMessageId = proof.entry.view.offerMessageId ?? `${row.run_id}-assistant`;
      if (proof.expired()) return close();
      const { checked, decision } = commitChecked(proof, apply);
      signal?.throwIfAborted();
      access(actor, key, lease);
      const confirmation = { ...checked, status: 'CHECKED' };
      const result = { operationId, offerDigest: locator.offerDigest, revisionId: checked.revisionId, evidenceId: checked.evidenceId,
        draftVersion: checked.draftVersion, applied: apply, ...(decision && decision) };
      const view = { confirmationDigest: locator.offerDigest, offerMessageId, confirmation };
      const runId = randomUUID(), version = row.version + 1;
      if (!Number.isSafeInteger(version)) throw conflict();
      db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(row.id, actor, operationId, bodyHash, runId, version);
      append(row, operationId, 'host', apply ? 'The checked change is in use.' : 'Saved the checked draft for later.',
        { ...confirmation, offerDigest: locator.offerDigest, offerMessageId }, undefined, undefined, undefined, undefined, result);
      db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,status='REVIEW_AVAILABLE',view=?,updated_at=?
        WHERE id=? AND owner_id=?`).run(version, runId, JSON.stringify(view), Date.now(), row.id, actor);
      return result;
    });
     if (previews.get(cacheKey) === preview) previews.delete(cacheKey);
     if (receipt.status === 'CLOSED') return receipt;
     fault?.({ stage: 'afterCommit', phase: 'SHARED_APPLY', runId: input.runId });
    return receipt;
  }
  async function confirm({ actor, targetKey, input, lease, signal, row, current, read, append }) {
    if (!input || Object.keys(input).length !== 3 || !row) throw conflict();
    const { offerDigest, runId, expectedVersion } = input;
    if (typeof offerDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(offerDigest)
        || row.run_id !== runId || row.version !== expectedVersion) throw conflict();
    const prior = JSON.parse(row.state), view = JSON.parse(row.view);
    if (prior.sessionId !== lease.sessionId || prior.targetKey !== targetKey) throw conflict();
    if (view.confirmationDigest === offerDigest) return read(); // Never resubmit an admitted confirmation.
    const { proposal } = view;
    if (!confirmableOffer(actor, targetKey, lease, row, proposal) || hash(proposal) !== offerDigest || signal?.aborted)
      throw conflict();
    if (live.size >= 2 || [...live.values()].some(job => job.owner === actor || job.projectId === targetKey)) throw conflict();
    const scopedAccess = () => { access(actor, targetKey, lease); return actor; };
    const { id, scope } = target(targetKey), controller = new AbortController();
    const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const savedView = confirmation => ({ confirmation, confirmationDigest: offerDigest, offerMessageId: view.offerMessageId });
    const update = (status, next, cancel = 0) => {
      if (db.prepare(`UPDATE authoring_conversations SET status=?,view=?,updated_at=?,cancel_requested=?
        WHERE id=? AND owner_id=? AND run_id=? AND version=?`).run(status, JSON.stringify(savedView(next)), Date.now(), cancel,
        row.id, actor, row.run_id, row.version).changes !== 1) throw conflict();
    };
    const owns = now => now?.id === row.id && now.run_id === row.run_id && now.version === row.version;
    const authorize = () => {
      scopedAccess();
      const now = current();
      if (active.aborted || !owns(now) || now.status !== 'RUNNING' || now.cancel_requested
          || JSON.parse(now.view).confirmationDigest !== offerDigest) throw conflict();
      return actor;
    };
    transaction(db, () => {
      scopedAccess();
      const now = current();
      if (!owns(now) || now.status !== 'AWAITING_USER' || now.view !== row.view || now.cancel_requested) throw conflict();
      update('RUNNING', empty('PREPARING'));
    });
    const job = { id: row.id, owner: actor, projectId: targetKey, ...(scope === 'PERSONAL' && { extensionId: id }),
      runId: row.run_id, controller, lease };
    live.set(row.run_id, job);
    job.promise = (async () => {
      try {
        const controls = { signal: active, saved(identity) {
          authorize();
          update('RUNNING', savedReceipt(identity));
        }, checked(proof) {
          authorize();
           update('RUNNING', { ...proof, status: proof.status ?? (proof.passed ? 'CHECKED' : 'CHECK_FAILED') });
        } };
        await preparationAdapter.confirm({ actor, target: targetKey, proposal, authorize, controls });
       } catch { /* The atomic ledger, not the thrown reply, says what committed. */ }
      try {
        transaction(db, () => {
          const now = current();
          if (!owns(now)) throw conflict();
          const ledger = JSON.parse(now.view);
          if (ledger.confirmationDigest !== offerDigest) throw conflict();
          const result = ledger.confirmation ? settled(ledger.confirmation) : empty('UNKNOWN');
          appendOutcome(append, row, ledger, result);
          update(['CHECKED', 'CHECK_FAILED', 'CHECK_INCONCLUSIVE'].includes(result.status) ? 'REVIEW_AVAILABLE'
            : result.status === 'SAVED_UNCHECKED' ? 'IDLE' : 'BLOCKED', result, now.cancel_requested);
        });
      } finally { live.delete(row.run_id); }
      fault?.({ stage: 'afterCommit', phase: 'SHARED_CONFIRM', runId: row.run_id });
    })();
    try { await job.promise; return read(); }
    catch (cause) {
      if (cause?.status !== 409) throw cause;
      throw new AppError(503, 'Read the saved confirmation before continuing.');
    }
  }
  function lifecycleView(actor, key, lease) {
    return withRuntimePackageCheck(() => readLifecycleView(actor, key, lease));
  }
  function readLifecycleView(actor, key, lease) {
    const authorize = () => { access(actor, key, lease); return actor; };
    authorize();
    const { id, scope } = target(key), team = scope === 'TEAM';
    const state = team ? teamCapability.state(actor, id, authorize) : lifecycle.state(actor, id, { includeHistory: false });
    const personalReview = !team && state.extension.hookId === PERSONAL_REVIEW;
     const saved = revision(actor, key, state, authorize), rev = team ? state.draft?.revisionId : state.draft?.id;
     const selected = team ? state.selection.revisionId : state.selection.revision?.id;
     let teamSelectionBlocked = team && (!state.selection.available || !!selected && (!state.selected || state.selected.revoked));
     if (team && selected && state.selected?.manifest?.format && !teamSelectionBlocked) {
       try {
         const { manifest, activation_id: activation } = teamCreateSelection(db, id);
         if (!activation) throw conflict();
         if (state.selected.manifest.hostId) teamCapability.verifyAlternateSelection(actor, id, selected, activation, manifest, authorize);
         else teamCapability.sharedCompletionBinding(id, selected, activation, manifest);
       } catch { teamSelectionBlocked = true; }
     }
     const preparedSource = (revisionId, identity) => {
       if (identity?.format !== PREPARED_MINI_APP) return null;
       try { return team ? teamCapability.source(actor, id, revisionId, authorize).sourceBundle
         : lifecycle.source(actor, revisionId, id).sourceBundle; }
      catch { return null; }
    };
     const prepared = preparedSource(rev, team ? state.draft?.manifest : state.draft?.pins);
     const showingLiveReview = personalReview && !!rev && rev === selected;
     const approvedEvidenceId = team ? state.approval?.evidenceId
       : showingLiveReview ? state.selection.approvedEvidenceId : state.approvedEvidenceId;
     const evidenceId = showingLiveReview ? approvedEvidenceId : state.evidence?.revisionId === rev && state.evidence?.id;
     let preparedReport;
     if (prepared && evidenceId) {
        try { preparedReport = team ? teamCapability.evidence(actor, id, evidenceId, authorize).report
         : lifecycle.evidence(actor, evidenceId, id); }
      catch { /* The draft is still readable when its check cannot be verified. */ }
    }
    const projects = personalReview && prepared ? reviewProjectPresentation(db, actor, prepared) : null;
    const behavior = prepared ? miniAppPresentation(actor, key, prepared, preparedReport, projects) : saved && savedPresentation(actor, key, saved);
    const reviewBlocked = projects?.unavailable ? 'project' : projects && !behavior.miniApp.review ? 'description' : null;
    const presentation = projects && { labels: projects.labels, rules: behavior.miniApp.review?.rules };
    const authorizeDecision = projects ? () => {
      authorize();
      const current = reviewProjectPresentation(db, actor, prepared);
      if (current.unavailable || json(current.labels) !== json(projects.labels)) throw conflict();
    } : authorize;
     const proof = behavior && evidenceId;
    let checked = null;
    if (proof && !prepared) {
      try {
        const report = team ? teamCapability.evidence(actor, id, proof, authorize).report : lifecycle.evidence(actor, proof, id);
        const names = memberNames(actor, { scope, id });
        const projectChecks = (binding, report) => completionReportBound(binding, rev, report) ? report.checks.map(({ branch, observed, classification }) => {
           const known = ['CREATED', 'UPDATED', 'UNCHANGED', 'ALLOW', 'DENY'].includes(branch) && !!observed || ['SKIPPED', 'NO_WRITE'].includes(branch)
            && classification === 'COMPLETED' && observed === null;
           return { known, task: known ? taskResult(observed, id => id === null ? null : names.get(id) ?? 'Unavailable teammate',
             ownedProjectCheck(binding.harness) ? id => personalProject(actor, id) : undefined) : null };
        }) : null;
         checked = saved.bundle ? presentHooks(saved.bundle.manifest).map(hook => projectChecks(saved.bundle.bindings[hook], report.reports?.[hook])) : projectChecks(saved.binding, report);
        if (saved.bundle && checked.some(part => part === null)) checked = null;
      } catch { /* An unreadable report cannot authorize an action or stand in for a known result. */ }
    }
    const semanticsChanged = !!prepared && (team ? state.eligibility.semanticsChanged === true : !lifecycle.semanticsCurrent(id, prepared));
     const approved = !!proof && approvedEvidenceId === proof;
     const checkedEligible = prepared ? !!preparedReport && !semanticsChanged
       && (team ? state.eligibility.eligible : showingLiveReview ? state.selection.eligible : state.evidence.eligible === true)
      : !!checked && (team ? state.eligibility.eligible : state.evidence.eligible === true);
    const eligible = checkedEligible && !reviewBlocked;
    const canIssue = prepared?.params === undefined || currentReviewSettings(prepared);
     const allSelections = !team && saved?.bundle && lifecycle.bundleSelection(actor);
     const selections = allSelections && Object.fromEntries(presentHooks(saved.bundle.manifest).map(hook => [hook, allSelections[hook]]));
    const selectionBase = prepared && prepared.selectionBase;
    const preparedHooks = selectionBase && !team && !Object.hasOwn(selectionBase, 'generation') ? Object.keys(selectionBase) : null;
     const on = !!rev && !teamSelectionBlocked && (!personalReview || state.selection.eligible)
       && (preparedHooks ? preparedHooks.every(hook => lifecycle.preparedSelection(actor, hook, id).revisionId === rev)
      : selections ? Object.values(selections).every(s => s.revisionId === rev) : selected === rev);
    const exactSelection = selectionBase && (team
      ? selectionBase.revisionId === selected && selectionBase.generation === state.selection.generation
       : lifecycle.preparedSelectionCurrent(actor, id, selectionBase));
    const occupied = selections ? lifecycle.bundleOccupied(actor, saved.bundle.manifest, rev)
      : !on && !exactSelection && (preparedHooks ? preparedHooks.some(hook => lifecycle.preparedSelection(actor, hook, id).revisionId) : !!selected);
     const occupants = occupied && selections ? lifecycle.bundleOccupantNames(actor, Object.keys(selections))
       : occupied && prepared && !team ? lifecycle.bundleOccupantNames(actor, preparedHooks ?? [BEFORE_CREATE]) : [];
    // A version its own Turn off stopped can be turned on again. Every other change needs a new check of the same saved source.
    const stopped = !!prepared && approved && !on && !exactSelection && (team
      ? teamCapability.stoppedActivation(id, rev)?.evidenceId === proof && teamCapability.stoppedActivation(id, rev).approvalId === state.approval.id
      : lifecycle.stoppedSelection(actor, rev, id));
    const turnedOff = !!behavior && !on && (team ? teamCapability.wasActivated(id, rev) : lifecycle.wasActivated(actor, rev));
    // An unchecked copy of a permanently stopped version cannot bring that version back.
    const revoked = team && (state.draft?.revoked === true || !!prepared && !state.evidence && teamCapability.sourceRevoked(id, rev));
     const action = canIssue && eligible && !on && selected !== rev && (prepared ? exactSelection || stopped : !(approved && occupied)) ? {
      revisionId: rev, evidenceId: proof, draftVersion: state.draftVersion, generation: state.selection.generation,
      approvalId: team && approved ? state.approval.id : null, approved, cases: prepared ? prepared.cases : saved.cases,
      ...(prepared && { expectedSelectionRevisionId: stopped ? null : selectionBase.revisionId }),
      ...(selections && { generations: Object.fromEntries(Object.entries(selections).map(([hook, s]) => [hook, s.generation])) }),
    } : null;
    const token = action ? hash({ actor, key, session: lease.sessionId, ...action, ...(presentation && { presentation }) }) : null;
    // Checking again needs nothing in use, or exactly the rule this version was prepared to replace. That rule stays on meanwhile.
    // It is not offered when the saved examples themselves can never qualify the version.
     const recheck = canIssue && prepared && completeNativeExamples(prepared, team ? state.draft.manifest : state.draft.pins)
       && !action && !on && selected !== rev && !revoked && !semanticsChanged && !occupied && !reviewBlocked
      && (!state.evidence || state.evidence.passed && !(team ? teamCapability : lifecycle).examplesFallShort(actor, id, rev))
      ? { revisionId: rev, draftVersion: state.draftVersion, generation: state.selection.generation, ...(team && { selectionRevisionId: selected }),
         ...(!team && { selections: lifecycle.preparedSelections(actor, id) }) } : null;
    const recheckToken = recheck ? hash({ actor, key, session: lease.sessionId, recheck, ...(presentation && { presentation }) }) : null;
    const picked = team && state.selected?.revisionId === selected ? state.selected : null;
    const selectedRule = picked?.manifest?.format && (on ? saved : revision(actor, key, { draft: picked }, authorize));
    let selectedReport;
    if (!on && picked?.manifest?.format === PREPARED_MINI_APP && state.selection.activation?.evidenceId) {
      try {
        const evidence = teamCapability.evidence(actor, id, state.selection.activation.evidenceId, authorize);
        if (evidence.revisionId === selected) selectedReport = evidence.report;
      } catch { /* Live examples remain readable when their pinned check is unavailable. */ }
    }
     const selectedPrepared = !on && picked?.manifest?.format === PREPARED_MINI_APP
       ? preparedSource(selected, picked.manifest) : null;
     const selectedBehavior = picked?.manifest?.format === PREPARED_MINI_APP
       ? on ? behavior : selectedPrepared && miniAppPresentation(actor, key, selectedPrepared, selectedReport)
      : selectedRule && (on ? behavior : savedPresentation(actor, key, selectedRule));
     const activeTeam = !team ? null : teamSelectionBlocked || selected && !selectedBehavior && (!picked || picked.manifest?.format)
       ? { status: 'unavailable', generation: state.selection.generation }
       : !selected ? { status: 'off', generation: state.selection.generation, ...(preparationAdapter && { neutral: true }) }
         : { status: 'on', behavior: selectedBehavior || null, generation: state.selection.generation,
           ...(!on && selectedRule?.bundle?.sequence && { orderedExamples: orderedExamples(actor, key, selectedRule.bundle.sequence) }),
          version: on ? state.draftVersion : state.selection.activation
            ? db.prepare("SELECT json_extract(input,'$.expectedDraftVersion') AS version FROM team_activations WHERE project_id=? AND id=?")
              .get(id, state.selection.activation.id)?.version ?? null : null,
          label: selectedBehavior ? null
          : picked.agreement?.summary || (picked.parameters?.title ? `Linked review: ${picked.parameters.title}` : 'Saved Team customization') };
    const disable = !team && selected && state.selection.revision?.extensionId === id
      ? { revisionId: selected, generation: state.selection.generation } : null;
     const disableToken = disable && !personalReview ? hash({ actor, key, session: lease.sessionId, disable }) : null;
     const priorPrepared = disable && !on && (!personalReview || state.selection.eligible) && preparedSource(selected, state.selection.revision?.pins);
    const earlierPersonal = disable && !on && !priorPrepared && revision(actor, key, { draft: state.selection.revision }, authorize);
    let priorPersonalReport;
    if (priorPrepared && state.selection.approvedEvidenceId) {
      try { priorPersonalReport = lifecycle.evidence(actor, state.selection.approvedEvidenceId, id); }
      catch { /* Never substitute the latest draft's check. */ }
    }
    const earlierPersonalBehavior = priorPrepared ? miniAppPresentation(actor, key, priorPrepared, priorPersonalReport)
      : earlierPersonal && savedPresentation(actor, key, earlierPersonal);
    // Draft numbers come from the confirmation receipt, never from revision order.
    const earlierPersonalVersion = earlierPersonalBehavior && db.prepare(`SELECT json_extract(m.payload,'$.receipt.draftVersion') AS version
      FROM authoring_messages m JOIN authoring_conversations c ON c.id=m.conversation_id AND c.owner_id=m.owner_id
      WHERE m.owner_id=? AND json_extract(c.state,'$.definitionId')=? AND json_extract(c.state,'$.targetKey')=?
        AND json_extract(m.payload,'$.receipt.revisionId')=? ORDER BY m.sequence DESC LIMIT 1`)
      .get(actor, definitionId, key, selected)?.version;
     const editVersions = {
       ...(prepared && !reviewBlocked && !semanticsChanged
         && !(teamSelectionBlocked && selected === rev) && { draft: rev }),
       ...((team ? picked?.manifest?.format === PREPARED_MINI_APP && activeTeam?.status === 'on' && !!activeTeam.behavior
         : state.selection.revision?.extensionId === id && state.selection.eligible && (on ? !!prepared : !!priorPrepared))
         && { live: selected }),
     };
      return { action, disable, recheck, authorize, authorizeDecision, id, team, personalReview,
       liveSource: team ? selectedReport?.passed && selectedPrepared : priorPersonalReport?.passed && priorPrepared,
       liveUnavailable: team ? !state.selection.available : !!selected && !state.selection.eligible,
        view: { scope, name: team ? state.project.name : lifecycle.displayName(actor, id, state.extension.name), ...(!team && !personalReview && state.extension.name === UNNAMED && { unnamed: true }), draftVersion: state.draftVersion,
         ...(saved?.bundle?.sequence && { orderedExamples: orderedExamples(actor, key, saved.bundle.sequence) }),
          behavior, checked, eligible, approved, on, occupied, occupants, token, disableToken, activeTeam, editVersions,
         ...(personalReview && checkedEligible && !on && { personalReviewRevisionId: rev }),
         ...(reviewBlocked && { reviewBlocked }),
         ...(recheckToken && { recheckToken }), ...(recheck && !state.evidence && { unchecked: true }),
         ...(turnedOff && { turnedOff }), ...(revoked && { revoked }),
         ...(preparationAdapter && { neutral: true }),
         ...(prepared && !on && !exactSelection && !stopped && { selectionChanged: true }),
         ...(semanticsChanged && !on && { semanticsChanged }),
        ...(prepared && exactSelection && !on && selected && { replacesActive: true }),
         ...(earlierPersonalBehavior && { earlierPersonal: { behavior: earlierPersonalBehavior,
           ...(earlierPersonal?.bundle?.sequence && { orderedExamples: orderedExamples(actor, key, earlierPersonal.bundle.sequence) }),
          version: Number.isSafeInteger(earlierPersonalVersion) && earlierPersonalVersion > 0 ? earlierPersonalVersion : null } }),
       legacyDraft: team && !!state.draft && !state.draft.manifest.format,
       inUse: !selected ? null : on ? 'This draft' : team ? 'A saved Team rule'
        : state.selection.revision?.extensionName ? lifecycle.displayName(actor, state.selection.revision.extensionId, state.selection.revision.extensionName)
          : 'An earlier Personal rule' } };
  }
     return { definitionId, access, allowsDiscussions, authoringBase, startsFresh, confirm, suggestionPreview, applySuggestion, suggestionReceipt, settleSuggestionDecision,
       settingsPreview, applySettings, settingsReceipt, settleSettingsDecision, useSavedSettings, allowsCombinedDecisions,
        editVersion(actor, key, lease, edit) { return withRuntimePackageCheck(() => {
         const { view } = lifecycleView(actor, key, lease);
         if (view.editVersions[edit.kind] !== edit.id) throw Object.assign(conflict(), { code: 'STUDIO_VERSION_CHANGED' });
         const scope = { actor, target: key, authorize: () => { access(actor, key, lease); return actor; } };
        if (!view.activeTeam && lifecycle.isReview(actor, target(key).id)) lifecycle.personalReviewRevision(actor, target(key).id, edit.id);
        return preparationAdapter.readPrior(scope, edit.id);
       }); },
     authoringContext(actor, key, lease, base) {
        const { view, personalReview, liveSource, liveUnavailable } = lifecycleView(actor, key, lease);
       const team = view.activeTeam;
       const candidate = team ? (team.status === 'on' ? team : null)
         : view.on ? { version: view.draftVersion } : view.earlierPersonal;
       const selected = liveUnavailable ? null : candidate;
       const status = selected ? 'LIVE' : liveUnavailable || team?.status === 'unavailable' || view.inUse ? 'BLOCKED' : 'OFF';
         const liveBehavior = view.on ? view.behavior : view.earlierPersonal?.behavior;
          const exclusions = selected && liveBehavior?.miniApp?.settings?.excludedProjects;
         return { ...(personalReview && { taskView: { name: view.name,
            ...(selected && { inUse: { version: selected.version, settings: exclusions ? { excludedProjects: exclusions } : null } }) } }),
          selection: { status, ...(selected && { version: selected.version }) },
         draft: base.revisionId && !base.fresh ? { revisionId: base.revisionId, version: view.draftVersion,
           checked: !!view.checked || view.eligible || view.approved, eligible: view.eligible, approved: view.approved } : null,
         liveSource: selected && !view.on ? liveSource : null,
         liveDiffers: !!selected && !view.on };
     },
    savedOffer(actor, key, authorize, receipt) {
      const { id, scope } = target(key), { revisionId, draftVersion } = receipt;
      try {
        authorize();
        const record = scope === 'TEAM' ? teamCapability.source(actor, id, revisionId, authorize) : lifecycle.source(actor, revisionId, id);
        if ((record.manifest ?? record.pins)?.format !== PREPARED_MINI_APP || !record.sourceBundle) throw conflict();
        return { draftVersion, behavior: miniAppPresentation(actor, key, record.sourceBundle),
          current: authoringBase(actor, key, authorize, true).revisionId === revisionId };
      } catch { throw new AppError(409, 'The confirmation saved a draft, but Daymark cannot open that exact revision. Check saved work.'); }
    },
    review(actor, key, lease) { return lifecycleView(actor, key, lease).view; },
    async decide(actor, key, lease, command, token, signal) {
      const { action, disable, recheck, view, authorize, authorizeDecision, team, id } = lifecycleView(actor, key, lease);
     if (command === 'disable') {
         if (!disable || !view.disableToken || token !== view.disableToken || signal?.aborted) throw conflict();
         lifecycle.disable(actor, { extensionId: id, generation: disable.generation }, authorize);
        return lifecycleView(actor, key, lease).view;
      }
      if (command === 'recheck') {
        if (!recheck || token !== view.recheckToken || signal?.aborted) throw conflict();
        let copied = false;
        try { await (team ? teamCapability : lifecycle).recheckPreparedMiniApp(actor, id, recheck, authorizeDecision, { signal, saved() { copied = true; } }); }
        catch (cause) {
          // The copy was saved but its check was lost. Show that exact state; it can be checked again and cannot be approved.
          if (!copied) throw cause?.status ? cause : conflict();
        }
        return lifecycleView(actor, key, lease).view;
      }
      if (!['approve', 'activate'].includes(command) || !action || token !== view.token
          || (command === 'activate') !== action.approved || signal?.aborted) throw conflict();
       const { revisionId, evidenceId, draftVersion, generation, approvalId, cases, generations, expectedSelectionRevisionId } = action;
      if (team) await teamCapability[command](actor, id, { revisionId, evidenceId, expectedDraftVersion: draftVersion, cases,
         operationId: randomUUID(), ...(command === 'activate' && { approvalId, expectedSelectionGeneration: generation }),
         ...(expectedSelectionRevisionId !== undefined && { expectedSelectionRevisionId, expectedSelectionGeneration: generation }) }, authorize, { signal });
      else if (generations && command === 'activate') lifecycle.activateTaskBundle(actor, { extensionId: id, revisionId, evidenceId, draftVersion, generations }, authorize);
      else lifecycle[command](actor, { extensionId: id, revisionId, evidenceId, draftVersion, generation }, authorizeDecision);
      return lifecycleView(actor, key, lease).view;
    },
    interrupted(view, row, append) {
      if (!view.confirmationDigest) return { code: 'RUN_INTERRUPTED' };
      const result = view.confirmation ? settled(view.confirmation) : empty('UNKNOWN');
      appendOutcome(append, row, view, result);
      return { ...view, confirmation: result, code: 'RUN_INTERRUPTED' };
    },
     preparationFailure(actor, key, code, inUse, linkedTaskSaveUnverified) {
       if (['LINK_UNAVAILABLE', 'BASE_MODEL_UNSUPPORTED', 'REPAIR_CHANGED_CANDIDATE', 'EXAMPLES_UNAVAILABLE', 'EXAMPLES_FAILED'].includes(code)) {
         if (linkedTaskSaveUnverified && (code === 'LINK_UNAVAILABLE' || code === 'REPAIR_CHANGED_CANDIDATE'))
           return 'The before-save rule would also check the linked task, but these examples couldn’t show that check separately. No draft was saved by this request. Is it enough to verify that the linked task is created and the original stays open until it is finished, or do you also need a separate example of the linked task’s save check?';
         const { reason, next } = offerProblem(code, inUse);
         return `${reason} No draft was saved by this request. ${next}`;
       }
       if (!code || code === 'INVALID_CANDIDATE' || code === 'INVALID_TOOL_ARGUMENTS')
         return 'Daymark couldn’t turn this request into a rule it could check. No draft was saved by this request. Say when the rule should run and what should happen, or give one example.';
       if (!key.startsWith('PERSONAL:') || !allowsDiscussions(actor, key)) return;
      return `${offerProblem(code).reason} No draft was saved by this request. Review your request before sending it again.`;
    },
    message(actor, key, { id, role, text, offer, receipt, failedRequestId, correctionExplanation }, confirmation) {
      // Task view uses the clearer notice on readback without rewriting saved messages.
      if (role === 'assistant' && !offer && text === 'Daymark couldn’t prepare a proposal. Nothing was saved. Ask the assistant to try again before confirming.'
          && key.startsWith('PERSONAL:') && allowsDiscussions(actor, key))
        text = NO_PROPOSAL_MESSAGE;
      const plan = orderedTeamCheck(offer?.qualification) && orderedOfferPlan(key, offer);
      const behavior = offer?.kind === PREPARED_MINI_APP
        ? Array.isArray(offer.source?.cases) && Array.isArray(offer.source?.programs) && offer.source.agreement
          && miniAppPresentation(actor, key, offer.source)
         : offer && offerPresentation(actor, key, offer, plan);
       const offerDigest = behavior && hash(offer);
       const matched = offerDigest && confirmation?.offerDigest === offerDigest
        && ['CHECKED', 'CHECK_FAILED', 'CHECK_INCONCLUSIVE', 'SAVED_UNCHECKED', 'UNSAVED', 'UNKNOWN'].includes(confirmation.status);
         return { id, role, text, ...(offer && { offer: behavior || null }), ...(failedRequestId && { failedRequestId }),
          ...(correctionExplanation && { correctionExplanation }),
         ...(offerDigest && { offerDigest }),
        ...(behavior && plan && { orderedExamples: orderedExamples(actor, key, plan) }),
        ...(matched && { offerCheck: { status: confirmation.status, eligible: confirmation.eligible === true } }),
        ...(receipt && { receipt }) };
    },
    offerReady: (actor, key, lease, row) => !!confirmableOffer(actor, key, lease, row, JSON.parse(row.view).proposal),
    readView(actor, key, lease, proposal, view, row) {
      const confirmation = view.confirmation?.status === 'PREPARING' && !live.has(row.run_id) || view.confirmationDigest && !view.confirmation
        ? empty('UNKNOWN') : view.confirmation ?? null;
      const behavior = confirmableOffer(actor, key, lease, row, proposal, true);
      const state = JSON.parse(row.state), diagnostic = state.offerDiagnostic;
      let blockedBy;
      if (key.startsWith('PERSONAL:') && row.status === 'BLOCKED' && diagnostic?.code === 'SELECTION_OCCUPIED'
          && preparationAdapter && Object.hasOwn(state.base?.hookSelections ?? {}, diagnostic.hook)) {
        const authorize = () => { access(actor, key, lease); return actor; };
        try {
          const { entries } = JSON.parse(readAuthoringCatalog(preparationAdapter, { actor, target: key, authorize }));
          if (authorizedSelectionHook(diagnostic.hook, lifecycle.preparedSelections(actor, target(key).id), entries))
            blockedBy = lifecycle.bundleOccupants(actor, [diagnostic.hook])[0];
        } catch { /* No occupant projection without current authority. */ }
      }
      const notPrepared = row.status === 'BLOCKED' && view.code === 'SHARED_OFFER_INVALID' && !blockedBy
        ? offerProblem(diagnostic?.code, !!state.base?.selectionRevisionId) : undefined;
        return { offer: behavior ? { ...behavior, target: key, digest: hash(proposal), messageId: view.offerMessageId ?? `${row.run_id}-assistant`,
           ...(state.edit && { editKind: state.edit.kind }), ...(state.suggestions?.current?.edit && { editId: state.suggestions.current.edit.id }),
         ...(view.offerMessageId && view.offerMessageId !== `${row.run_id}-assistant` && { retained: true }),
         ...(proposal.recoveryId && { recovered: true }),
        } : null, confirmation,
         baseDraftVersion: state.baseDraft?.draftVersion ?? null,
         ...(blockedBy && { blockedBy: blockedBy.name, blockedById: blockedBy.id }), ...(notPrepared && { notPrepared }),
         canConfirm: !!behavior,
          offerStale: !!(proposal?.description || proposal?.kind === PREPARED_MINI_APP) && !behavior };
    },
  };
}
