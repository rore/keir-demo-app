import { randomUUID } from 'node:crypto';
import { isCompilerDiagnosticCode } from './compiler.mjs';
import { AppError, transaction } from './data.mjs';
import { digest, json } from './extension-catalog.mjs';
import { AuthoringError } from './authoring-provider.mjs';
import { AUTHORING_TOOLS, createAuthoringState, loadAuthoringInstructions, runAuthoringTurn } from './keir-authoring-agent.mjs';
import { teamAuthoringHost, teamConversationTools, teamConversationHandlers, teamConversationInstructions } from './team-authoring-host.mjs';
import { authoringTranscript } from './authoring-transcript.mjs';
import { authorizedSelectionHook, canPrepareWith, miniAppAuthoringHandler, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { PREPARED_MINI_APP, validateScopedOperations } from './mini-app-preparation.mjs';

const teamDefinition = 'daymark.team-authoring/1';
const clarificationTool = AUTHORING_TOOLS.find(({ name }) => name === 'ask_clarification');
const feasibilityTools = AUTHORING_TOOLS
  .filter(({ name }) => name === 'discover_catalog' || name === 'ask_clarification')
  .map(tool => tool.name === 'discover_catalog'
    ? { ...tool, description: 'Read the authorized capability catalog for this target, including whether it is complete, partial or unavailable.' }
    : tool);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const version = value => Number.isSafeInteger(value) && value >= 0;
const draftMatches = (a, b) => a?.revisionId === b?.revisionId && a?.draftVersion === b?.draftVersion && a?.suiteDigest === b?.suiteDigest;
const conflict = () => new AppError(409, 'The saved discussion or draft changed. Read it before continuing.');
const unavailableDiscussion = () => Object.assign(new AppError(404, 'That Team discussion is unavailable.'), { code: 'DISCUSSION_UNAVAILABLE' });
const repairStopReasons = new Set([
  'ORIGINAL_ACTION_AMBIGUOUS', 'ORDERED_EXAMPLES_NOT_PRESERVED', 'HOOK_EXAMPLES_UNCOMPARABLE', 'HOOK_EXAMPLES_DIFFERED',
]);
const offerRejectionCodes = new Set([
  'REQUIRED_FIELD', 'UNEXPECTED_FIELD', 'WRONG_FIELD_TYPE', 'UNSUPPORTED_FIELD_VALUE', 'INVALID_OFFER_SHAPE',
   'DUPLICATE_NAME', 'BINDING_CASES_MISMATCH', 'INVALID_STRUCTURED_BINDING', 'INVALID_HOOK_EXAMPLES', 'LINKED_SOURCE_WITNESS_REQUIRED',
  'TEAM_EXAMPLE_ACTOR_UNAVAILABLE', 'TEAM_EXAMPLE_EFFECT_INVALID', 'TEAM_EXAMPLE_SEQUENCE_INVALID', 'TEAM_SEQUENCE_REQUIRED',
  'SAVED_REFERENCE_UNAVAILABLE', 'SAVED_REFERENCE_MODEL_UNAVAILABLE', 'SAVED_REFERENCE_MODEL_MISMATCH',
  'TRIGGER_DUE_CHECK_UNAVAILABLE', 'TRIGGER_DUE_WITNESSES_REQUIRED', 'AFTER_SAVE_STATUS_EXAMPLE_UNAVAILABLE',
  'BEFORE_SAVE_WITNESSES_REQUIRED', 'OR_WITNESSES_REQUIRED', 'NEGATED_TAG_WITNESSES_REQUIRED',
  'UNSUPPORTED_DESCRIPTION', 'BUSINESS_OUTCOME_MISMATCH', 'BINDING_DID_NOT_COMPILE',
]);

// Use the same durable conversation, operation and spend journal as Personal.
// The project binding lives in the conversation state and is never taken from the model.
export function createTeamAuthoringTurns(options) { return createScopedAuthoringTurns(options); }

export function createScopedAuthoringTurns({ db, capability, projects, access, live, availability, provider, budget, reserve,
  recordDispatchResult, safeMessage, codeFor, shared, feasibility, issuanceClosed = false }) {
  const definitionId = shared?.definitionId ?? teamDefinition, targetField = shared ? '$.targetKey' : '$.projectId';
  const scope = `owner_id=? AND json_extract(state,'$.definitionId')=? AND json_extract(state,'${targetField}')=?`;
  const rowFor = (actor, projectId, id) => db.prepare(`SELECT * FROM authoring_conversations WHERE ${scope}
    ${id === undefined ? 'ORDER BY created_at DESC, rowid DESC LIMIT 1' : 'AND id=?'}`)
    .get(actor, definitionId, projectId, ...(id === undefined ? [] : [id]));
  function teamDiscussion(key) {
    if (!shared || !key.startsWith('TEAM:')) throw new AppError(400, 'Choose a Team discussion.');
  }
  function selectedRow(actor, key, id) {
    if (id === undefined) return rowFor(actor, key);
    teamDiscussion(key);
    if (id === 'new') return undefined;
    if (!token(id)) throw new AppError(400, 'Choose an exact Team discussion.');
    const row = rowFor(actor, key, id);
    if (!row) throw unavailableDiscussion();
    return row;
  }
  const savedWork = (actor, projectId, lease, row) => {
    access(actor, projectId, lease);
    const { legacyDraft, revisions } = capability.savedWork(actor, projectId);
    const discussion = !!row;
    return { savedControls: discussion || revisions, canContinue: discussion || legacyDraft };
  };
  transaction(db, () => {
    const interrupted = db.prepare(`SELECT id,owner_id,run_id,view FROM authoring_conversations
      WHERE json_extract(state,'$.definitionId')=? AND status IN ('RUNNING','CANCELLING')`).all(definitionId);
    for (const row of interrupted) {
      db.prepare(`UPDATE authoring_dispatches SET outcome='UNKNOWN' WHERE conversation_id=? AND owner_id=? AND run_id=? AND outcome IS NULL`)
        .run(row.id, row.owner_id, row.run_id);
      const view = shared?.interrupted(JSON.parse(row.view), row, append) ?? { code: 'RUN_INTERRUPTED' };
      db.prepare(`UPDATE authoring_conversations SET cancel_requested=1,status='INTERRUPTED',view=?
        WHERE id=? AND run_id=?`).run(JSON.stringify(view), row.id, row.run_id);
    }
  });
  const messagesFor = row => db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
    ORDER BY sequence DESC LIMIT 20`).all(row.id, row.owner_id).reverse().map(item => JSON.parse(item.payload));
  function append(row, id, role, text, receipt, offer) {
    if (!text) return;
    const sequence = db.prepare('SELECT coalesce(max(sequence),0)+1 AS n FROM authoring_messages WHERE conversation_id=?').get(row.id).n;
    db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)')
      .run(row.id, row.owner_id, sequence, id, JSON.stringify({ id, role, kind: 'text', text, ...(receipt && { receipt }), ...(offer && { offer }) }));
  }
  function page(row, actor, key, before) {
    if (before !== undefined && (!version(before) || before === 0 || !db.prepare(
      'SELECT 1 FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND sequence=?').get(row.id, actor, before))) throw conflict();
    const rows = db.prepare(`SELECT sequence,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND sequence<?
      ORDER BY sequence DESC LIMIT 21`).all(row.id, actor, before ?? Number.MAX_SAFE_INTEGER);
    const confirmMessage = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?');
    const messages = [];
    // Leave space for the cursor, wrapper, and separators in the encoded page.
    let size = 64;
    for (const { sequence, payload } of rows.slice(0, 20)) {
      const message = JSON.parse(payload);
      const confirmId = message.offer && message.role === 'assistant' && message.id.endsWith('-assistant')
        ? message.id.slice(0, -'-assistant'.length) + '-confirm' : null;
      const confirmation = confirmId && confirmMessage.get(row.id, actor, confirmId);
      const saved = confirmation ? JSON.parse(confirmation.payload) : null;
      const receipt = saved?.id === confirmId && saved.role === 'host' ? saved.receipt : undefined;
      const item = { sequence, ...shared.message(actor, key, message, receipt) };
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size + bytes > 65536) {
        if (messages.length) break;
        // Keep the proposal and exact receipt status when the two presentations
        // cannot fit in one page. The saved rule still retains its full examples.
        const { orderedExamples, ...bounded } = item;
        return { before: rows.length > 1 ? sequence : null,
          messages: [{ ...bounded, ...(orderedExamples && { orderedExamplesOmitted: true }) }] };
      }
      size += bytes;
      messages.push(item);
    }
    return { before: rows.length > messages.length ? messages.at(-1).sequence : null, messages: messages.reverse() };
  }
  function read(actor, projectId, lease, discussionId) {
    access(actor, projectId, lease);
    return readRow(actor, projectId, lease, selectedRow(actor, projectId, discussionId));
  }
  function readRow(actor, projectId, lease, row) {
    const compatibility = shared ? {} : savedWork(actor, projectId, lease, row);
    if (!row) return { availability: availability(), conversation: null, ...compatibility };
    const { proposal, ...view } = JSON.parse(row.view);
    return { availability: availability(), ...compatibility, conversation: {
      id: row.id, version: row.version, status: row.status, runId: row.run_id,
      ...(shared ? { code: view.code, ...page(row, actor, projectId),
        ...shared.readView(actor, projectId, lease, proposal, view, row) }
        : { ...view, messages: messagesFor(row), agreement: proposal?.agreement ?? null }),
    } };
  }

  async function turn(actor, projectId, input, lease, { continueOnly = false, discussionId } = {}) {
    access(actor, projectId, lease);
    const notesOption = !!input && Object.hasOwn(input, 'includeTaskNotes');
    if (!input || Object.keys(input).length !== (notesOption ? 5 : 4)
        || notesOption && (!shared || !projectId.startsWith('PERSONAL:') || typeof input.includeTaskNotes !== 'boolean')
        || !token(input.operationId) || !version(input.expectedVersion)
        || !version(input.expectedDraftVersion) || typeof input.text !== 'string' || !input.text.trim() || !input.text.isWellFormed()
        || Buffer.byteLength(input.text) > 8192) throw new AppError(400, 'Send a short request with its saved version.');
    const prior = selectedRow(actor, projectId, discussionId), hash = digest(json(input));
    if (discussionId === undefined && shared && projectId.startsWith('TEAM:') && db.prepare(
      `SELECT 1 FROM authoring_conversations WHERE ${scope} LIMIT 1 OFFSET 1`).get(actor, definitionId, projectId)) throw conflict();
    const fresh = discussionId === 'new';
    const replay = db.prepare('SELECT conversation_id,body_hash FROM authoring_operations WHERE owner_id=? AND operation_id=?')
      .get(actor, input.operationId);
    if (replay) {
      const original = fresh ? rowFor(actor, projectId, replay.conversation_id) : prior;
      if (!original || original.id !== replay.conversation_id || replay.body_hash !== hash
        || fresh && original.creation_operation_id !== input.operationId) throw conflict();
      return read(actor, projectId, lease, fresh ? original.id : discussionId);
    }
    if (issuanceClosed || continueOnly && !savedWork(actor, projectId, lease, prior).canContinue)
      throw new AppError(409, 'Start a new customization in Shared Studio.');
    const instructions = feasibility ? feasibility.instructions
      : loadAuthoringInstructions(shared?.instructions(projectId) ?? teamConversationInstructions)?.split('\n## Simulate and submit\n', 1)[0];
    const available = availability(Boolean(instructions));
    if (!available.available) throw new AppError(503, safeMessage(available.code));
    if (live.size >= 2 || [...live.values()].some(job => job.owner === actor || job.projectId === projectId))
      throw new AppError(429, safeMessage('AI_BUSY'));
    if (input.expectedVersion !== (prior?.version ?? 0) || ['RUNNING', 'CANCELLING'].includes(prior?.status)) throw conflict();
    const id = prior?.id ?? randomUUID(), runId = randomUUID(), controller = new AbortController();
    const authorize = () => { access(actor, projectId, lease); return actor; };
    const preparationPacket = feasibility?.preparationPacket;
    const adapter = feasibility?.adapter;
    const hostScope = { actor, target: projectId, authorize };
    const readIsolation = () => { authorize(); return json(adapter?.isolation?.(hostScope) ?? null); };
    const isolation = preparationPacket && readIsolation();
    const isolationDeclarations = isolation ? JSON.parse(isolation) : null;
    const packet = feasibility?.compiler && canPrepareWith(adapter) && isolation !== 'null'
      ? preparationPacket : undefined;
    const readBase = () => shared.authoringBase(actor, projectId, authorize, !!packet);
    const readCatalog = () => readAuthoringCatalog(adapter ?? feasibility, hostScope);
    const canExport = (saved, entries) => {
      try {
        validateScopedOperations(saved.cases, isolationDeclarations, entries);
        return saved.programs.every(({ model, entrypoint }) => !!resolvePublishedDefinition(adapter, hostScope, entries, model, entrypoint));
      } catch { return false; }
    };
    let catalogAtDiscovery;
    const scoped = feasibility ? {
      base: readBase,
      readDraft() {
        const { generation, ...draft } = readBase();
        return draft;
      },
      discover() {
        const catalog = readCatalog();
        if (catalogAtDiscovery !== undefined && catalogAtDiscovery !== catalog) throw new AuthoringError('STALE_CONTEXT');
        catalogAtDiscovery = catalog;
        const declarations = JSON.parse(catalog);
        const saved = packet && adapter.readPrior?.(hostScope);
         const priorUnavailable = !!saved && (saved.unavailable === true || !canExport(saved, declarations.entries));
        return { ...declarations,
          ...(isolationDeclarations && { isolation: isolationDeclarations }),
          ...(packet ? { base: baseRef, prior: priorUnavailable ? null : saved ?? null, ...(priorUnavailable && { priorUnavailable }) }
            : preparationPacket ? { preparation: 'UNAVAILABLE' } : {}) };
      },
    } : shared ? shared.host(actor, projectId, authorize, prior, input.includeTaskNotes === true, fresh)
      : teamAuthoringHost({ capability, projects, actor, projectId, authorize });
    const start = scoped.readDraft();
    if (start.draftVersion !== input.expectedDraftVersion) throw conflict();
    const state = createAuthoringState({ ownerId: actor, sessionId: lease.sessionId, conversationId: id, runId });
    Object.assign(state, { version: input.expectedVersion, definitionId, projectId, handles: start, baseDraft: start });
    const base = shared && scoped.base();
    const baseRef = packet && digest(json({ id, runId, base, actor, projectId, sessionId: lease.sessionId }));
    // Keep the latest HTTP or transport failure in private state without a schema change.
    const previousFailure = prior ? JSON.parse(prior.state).providerFailure : undefined;
    const encoded = ({ offerDiagnostic, repairStop, providerFailure = previousFailure } = {}) => JSON.stringify({
      definitionId, ...(shared ? { targetKey: projectId, base } : { projectId }),
      sessionId: lease.sessionId, baseDraft: start, handles: state.handles, offerDiagnostic, repairStop, providerFailure });
    const row = { id, owner_id: actor };
    const transcriptRows = () => prior ? db.prepare(`SELECT payload FROM authoring_messages
      WHERE conversation_id=? AND owner_id=? ORDER BY sequence DESC`).iterate(prior.id, actor) : [];
    const transcript = preparationPacket ? facts => facts.priorUnavailable ? { messages: [], truncated: true }
      : authoringTranscript(transcriptRows(), offer => packet && offer.kind === PREPARED_MINI_APP
        && offer.hostId === adapter.id && canExport(offer.source, facts.entries))
      : authoringTranscript(transcriptRows());
    const ctx = { owner: actor, projectId, id, runId, lease, controller, admitted: false, tracked: new Set(),
      ...(shared && projectId.startsWith('PERSONAL:') && { extensionId: projectId.slice('PERSONAL:'.length) }) };
     const currentRow = () => rowFor(actor, projectId, id);
    const ownsRun = saved => saved?.id === id && saved.run_id === runId && saved.version === state.version;
    const current = () => {
      if (controller.signal.aborted) return false;
      try { authorize(); } catch { return false; }
      const saved = currentRow();
      return ctx.admitted ? ownsRun(saved) && JSON.parse(saved.state).sessionId === lease.sessionId && saved.cancel_requested === 0
         : (saved?.version ?? 0) === input.expectedVersion && (prior ? saved?.id === prior.id
           : fresh || !rowFor(actor, projectId)) && draftMatches(start, scoped.readDraft())
           && (!shared || json(base) === json(scoped.base()));
    };
    const catalogCurrent = () => {
      if (!feasibility || catalogAtDiscovery === undefined) return true;
      try { return readCatalog() === catalogAtDiscovery && (!preparationPacket || readIsolation() === isolation); }
      catch { return false; }
    };
    const prepareTool = packet && miniAppAuthoringHandler(packet, {
      compiler: feasibility.compiler, target: projectId, base, hostId: adapter.id,
      snapshot: () => digest(catalogAtDiscovery), isolationDigest: digest(isolation),
      check(candidate) {
        if (!current() || !catalogAtDiscovery || !catalogCurrent() || candidate.base !== baseRef
            || candidate.snapshot !== JSON.parse(catalogAtDiscovery).snapshot || json(base) !== json(scoped.base()))
          throw new AuthoringError('STALE_CONTEXT');
      },
      resolveDefinition: (model, entrypoint) =>
        resolvePublishedDefinition(adapter, hostScope, JSON.parse(catalogAtDiscovery).entries, model, entrypoint),
      validatePlan(programs, cases) {
        validateScopedOperations(cases, isolationDeclarations, JSON.parse(catalogAtDiscovery).entries);
        adapter.validatePlan({ ...hostScope, programs, cases, base });
      },
    });
    const context = { ownerId: actor, sessionId: lease.sessionId, conversationId: id, runId, current,
      budget: { remainingMicros: budget() },
      checkpoint(value) {
        transaction(db, () => {
          if (!current()) throw new AuthoringError('STALE_CONTEXT');
          const cp = value.checkpoint;
          if (cp.phase === 'ADMIT') {
            const now = Date.now();
            if (prior) db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,status='RUNNING',cancel_requested=0,
              updated_at=?,state=?,view='{}' WHERE id=? AND owner_id=?`).run(value.version, runId, now, encoded(), id, actor);
            else db.prepare(`INSERT INTO authoring_conversations
              (id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
              VALUES (?,?,?,?,?,'RUNNING',0,?,?,'[]','{}',?)`).run(id, actor, input.operationId, value.version, runId, now, encoded(), now);
            db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(id, actor, input.operationId, hash, runId, value.version);
            append(row, input.operationId, 'user', input.text);
          } else if (cp.phase === 'DISPATCH') {
           const micros = cp.kind === 'provider' ? native.reserveMicros : 0;
           if (micros && preparationPacket && !catalogCurrent()) throw new AuthoringError('STALE_CONTEXT');
            if (micros) reserve(micros);
            db.prepare('INSERT INTO authoring_dispatches VALUES (?,?,?,?,?,?,?,NULL,NULL)')
              .run(id, actor, runId, cp.ordinal, cp.kind, cp.callId ?? null, micros);
          } else if (cp.phase === 'RESULT') {
            recordDispatchResult(id, actor, runId, cp);
            const providerFailure = cp.providerFailure && { runId, ordinal: cp.ordinal, ...cp.providerFailure };
            db.prepare('UPDATE authoring_conversations SET state=? WHERE id=? AND run_id=?')
              .run(encoded({ providerFailure }), id, runId);
          }
        });
        if (value.checkpoint.phase === 'ADMIT') ctx.admitted = true;
        context.budget.remainingMicros = budget();
      },
    };
    const track = async work => {
      const pending = Promise.resolve().then(work);
      ctx.tracked.add(pending);
      try { return await pending; } finally { ctx.tracked.delete(pending); }
    };
    let native;
    try { native = provider(); } catch { throw new AppError(503, safeMessage('TOOL_FAILED')); }
    live.set(runId, ctx);
    ctx.promise = (async () => {
      try {
         const result = await runAuthoringTurn({ provider: { ...native, complete: value => track(() => {
           if (preparationPacket && !catalogCurrent()) throw new AuthoringError('STALE_CONTEXT');
           return native.complete(value);
         }) },
           host: scoped, tools: preparationPacket ? [clarificationTool, ...(packet ? [packet.prepareCandidateTool] : [])]
             : feasibility ? feasibilityTools : shared ? shared.tools(projectId) : teamConversationTools,
           ...(preparationPacket && { maxProviderCalls: 2, requireDiagnosedRepair: true }),
           firstOffer: fresh && !feasibility ? shared?.firstOffer(projectId) : undefined,
           hostTools: packet ? { prepare_candidate: prepareTool }
             : feasibility ? {} : shared ? shared.handlers(projectId) : teamConversationHandlers, context, state,
           instructions, discoverBeforeReply: true, transcript,
           input: { id: input.operationId, expectedVersion: input.expectedVersion, text: input.text }, signal: controller.signal });
        await Promise.allSettled([...ctx.tracked]);
        if (!ctx.admitted) throw new AppError(409, safeMessage(codeFor(result.code)));
        transaction(db, () => {
          const saved = currentRow();
          if (!ownsRun(saved)) return;
          const cancelled = saved.cancel_requested === 1 || controller.signal.aborted;
          const accepted = !cancelled && current() && catalogCurrent() && draftMatches(state.handles, scoped.readDraft())
            && (!shared || json(base) === json(scoped.base()));
          const status = cancelled ? 'CANCELLED' : accepted ? result.status : 'BLOCKED';
          const code = cancelled ? 'CANCELLED' : !accepted ? 'STALE_CONTEXT' : result.code ? codeFor(result.code) : null;
           const proposal = accepted && (!feasibility || packet) ? result.proposal : undefined;
            const diagnostic = result.diagnostics?.[0];
             let offerDiagnostic;
             if (packet && projectId.startsWith('PERSONAL:')) {
               if (accepted && catalogAtDiscovery && code === 'SHARED_OFFER_INVALID' && diagnostic?.code === 'SELECTION_OCCUPIED'
                   && diagnostic.path?.startsWith('/selection/')) {
                 const hook = diagnostic.path.slice('/selection/'.length);
                 if (authorizedSelectionHook(hook, base.hookSelections, JSON.parse(catalogAtDiscovery).entries))
                   offerDiagnostic = { code: diagnostic.code, hook };
               }
             } else if (shared && ['SHARED_OFFER_INVALID', 'PROVIDER_REPLY_BODY_INTERRUPTED'].includes(code)) offerDiagnostic = diagnostic;
           let repairStop;
           if (accepted && fresh && shared && projectId.startsWith('TEAM:') && status === 'AWAITING_USER' && !proposal
               && repairStopReasons.has(result.repairStop?.reason)) {
              const { reason, firstRejectionCode, firstExampleLocation } = result.repairStop;
              repairStop = { reason, ...(typeof firstRejectionCode === 'string'
                && (offerRejectionCodes.has(firstRejectionCode) || isCompilerDiagnosticCode(firstRejectionCode)) && { firstRejectionCode }),
                ...(firstRejectionCode === 'INVALID_HOOK_EXAMPLES' && firstExampleLocation && { firstExampleLocation }) };
           }
           const dueMessage = offerDiagnostic?.code === 'TRIGGER_DUE_CHECK_UNAVAILABLE'
             ? 'Daymark can’t verify this due-date condition for the requested rule. No proposal was made and no draft was saved.'
             : offerDiagnostic?.code === 'TRIGGER_DUE_WITNESSES_REQUIRED'
               ? 'The examples don’t show when a due date changes what the rule does. No proposal was made and no draft was saved.'
                 : offerDiagnostic?.code === 'BUSINESS_OUTCOME_MISMATCH'
                   ? 'The rule does not match the agreed situations. No proposal was made and no draft was saved.'
                   : null;
           const text = dueMessage ?? (code ? safeMessage(code) : accepted ? result.message?.slice(0, 8192) : null);
          append(row, `${runId}-assistant`, 'assistant', text, undefined, shared && proposal);
          db.prepare(`UPDATE authoring_dispatches SET outcome='UNKNOWN' WHERE conversation_id=? AND owner_id=? AND run_id=? AND outcome IS NULL`).run(id, actor, runId);
          db.prepare('UPDATE authoring_conversations SET status=?,updated_at=?,state=?,view=? WHERE id=? AND run_id=?')
            .run(status, Date.now(), encoded({ offerDiagnostic, repairStop, providerFailure: JSON.parse(saved.state).providerFailure }),
              JSON.stringify({ code, proposal }), id, runId);
        });
      } finally { live.delete(runId); }
    })();
    if (!ctx.admitted) await ctx.promise;
    else void ctx.promise.catch(() => {});
    return read(actor, projectId, lease, fresh ? id : discussionId);
  }

  function cancel(actor, projectId, input, lease, discussionId) {
    access(actor, projectId, lease);
    const row = selectedRow(actor, projectId, discussionId);
    if (!input || Object.keys(input).length !== 2 || !token(input.runId) || !version(input.expectedVersion)
        || row?.run_id !== input.runId || row?.version !== input.expectedVersion) throw conflict();
    if (row.status === 'RUNNING' || row.status === 'CANCELLING') {
      db.prepare("UPDATE authoring_conversations SET cancel_requested=1,status='CANCELLING' WHERE id=? AND run_id=?").run(row.id, row.run_id);
      live.get(row.run_id)?.controller.abort();
    }
    return read(actor, projectId, lease, discussionId);
  }
  async function confirm(actor, projectId, input, lease, signal, discussionId) {
    access(actor, projectId, lease);
    const row = selectedRow(actor, projectId, discussionId);
    if (shared) return shared.confirm({ actor, targetKey: projectId, input, lease, signal, row,
      current: () => row && rowFor(actor, projectId, row.id),
      read: () => read(actor, projectId, lease, discussionId === undefined ? undefined : row?.id), append });
    if (!input || Object.keys(input).length !== 2 || !token(input.runId) || !version(input.expectedVersion)
        || row?.run_id !== input.runId || row.version !== input.expectedVersion || row.status !== 'AWAITING_USER') throw conflict();
    const { proposal } = JSON.parse(row.view), prior = JSON.parse(row.state);
     if (!proposal || prior.sessionId !== lease.sessionId || [...live.values()].some(job => job.projectId === projectId)) throw conflict();
    const controller = new AbortController();
    const authorize = () => {
      access(actor, projectId, lease);
      const now = rowFor(actor, projectId);
      if (now?.run_id !== row.run_id || now.version !== row.version
          || now.status !== 'AWAITING_USER' || now.view !== row.view) throw conflict();
      return actor;
    };
    const host = teamAuthoringHost({ capability, projects, actor, projectId, authorize });
    if (!draftMatches(prior.handles, host.readDraft())) throw conflict();
    const job = { owner: actor, projectId, id: row.id, runId: row.run_id, controller, lease };
    live.set(row.run_id, job);
    job.promise = (async () => {
      try {
        const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        let draft;
        try { draft = await host.save(proposal, { draft: prior.handles, signal: active }); }
        catch (error) {
          if (error instanceof AuthoringError && error.code === 'TEAM_OFFER_INVALID') {
            authorize();
            transaction(db, () => {
              db.prepare("UPDATE authoring_conversations SET status='BLOCKED',view=?,updated_at=? WHERE id=? AND run_id=?")
                .run(JSON.stringify({ proposal, confirmRejected: true }), Date.now(), row.id, row.run_id);
              append(row, `${row.run_id}-confirm`, 'host', 'Daymark could not compile the proposed rule or validate its examples. No draft was saved.');
            });
            throw Object.assign(new AppError(422, safeMessage(error.code)), { code: error.code });
          }
          if (error instanceof AuthoringError && error.code === 'STALE_DRAFT') throw conflict();
          throw error;
        }
        authorize(); // The save is known committed even if the browser has gone away.
         db.prepare("UPDATE authoring_conversations SET status='IDLE',view='{}',updated_at=? WHERE id=? AND run_id=?")
           .run(Date.now(), row.id, row.run_id);
        // Save already committed. An unavailable check must not ask the user to prepare it again.
        const authorizeCheck = () => {
          access(actor, projectId, lease);
          const now = rowFor(actor, projectId);
          if (now?.run_id !== row.run_id || now.version !== row.version || now.status !== 'IDLE') throw conflict();
          return actor;
        };
        const checkHost = teamAuthoringHost({ capability, projects, actor, projectId, authorize: authorizeCheck });
         try {
           const proof = await checkHost.simulate(draft.revisionId, draft.draftVersion, active);
           append(row, `${row.run_id}-confirm`, 'host', proof.eligible
             ? 'The draft was saved and its examples passed. It is not approved or turned on.'
             : 'The draft was saved, but it is not ready for approval.');
         }
        catch {
          authorizeCheck();
          if (!draftMatches(draft, checkHost.readDraft())) throw conflict();
           db.prepare("UPDATE authoring_conversations SET view=? WHERE id=? AND run_id=?")
             .run(JSON.stringify({ checkUnavailable: true }), row.id, row.run_id);
           append(row, `${row.run_id}-confirm`, 'host', 'The draft was saved. Its example checks are unavailable.');
        }
      } finally { live.delete(row.run_id); }
    })();
    await job.promise;
    return read(actor, projectId, lease);
  }
  return { read, turn, cancel, confirm,
    ...(!shared && { savedWork: (actor, projectId, lease) => savedWork(actor, projectId, lease, rowFor(actor, projectId)) }),
    ...(shared && { older(actor, key, before, lease, discussionId) {
      access(actor, key, lease);
      const row = selectedRow(actor, key, discussionId);
      if (!row) throw conflict();
      return page(row, actor, key, before);
    }, discussions(actor, key, lease, before) {
      access(actor, key, lease);
      teamDiscussion(key);
      if (before !== undefined && (!token(before) || before === 'new')) throw conflict();
      const cursor = before === undefined ? null : selectedRow(actor, key, before).created_at;
      const rows = db.prepare(`SELECT id, created_at, status, (SELECT json_extract(payload,'$.text')
        FROM authoring_messages WHERE conversation_id=c.id AND owner_id=c.owner_id ORDER BY sequence LIMIT 1) AS title
        FROM authoring_conversations c WHERE ${scope} AND (? IS NULL OR (created_at,id)<(?,?))
        ORDER BY created_at DESC,id DESC LIMIT 21`).all(actor, definitionId, key, cursor, cursor, before ?? null);
      const items = rows.slice(0, 20).map(({ id, created_at, status, title }) => ({
        id, status, createdAt: created_at, title: (title ?? 'Saved discussion').slice(0, 120).toWellFormed(),
      }));
      return { items, before: rows.length > items.length ? items.at(-1).id : null };
    }, recoverDiscussion(actor, key, lease, operationId) {
      access(actor, key, lease);
      teamDiscussion(key);
      if (!token(operationId)) throw new AppError(400, 'Use the original discussion operation.');
      const operation = db.prepare(`SELECT conversation_id AS discussionId, run_id AS runId, admitted_version AS version
        FROM authoring_operations WHERE owner_id=? AND operation_id=?`).get(actor, operationId);
      const row = operation && rowFor(actor, key, operation.discussionId);
      if (!row || row.creation_operation_id !== operationId || operation.version !== 1) throw unavailableDiscussion();
      return { ...read(actor, key, lease, row.id), operation: { ...operation, id: operationId } };
    }, recoverConfirmation(actor, key, lease, input) {
      access(actor, key, lease);
      const unavailable = () => key.startsWith('PERSONAL:')
        ? new AppError(404, 'That saved confirmation is unavailable.') : unavailableDiscussion();
      const { runId, expectedVersion, offerDigest, rejected } = input;
      if (!token(runId) || !version(expectedVersion) || typeof offerDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(offerDigest))
        throw new AppError(400, 'Use the original confirmation identity.');
      const matches = db.prepare(`SELECT conversation_id FROM authoring_operations
         WHERE owner_id=? AND run_id=? AND admitted_version=?`).all(actor, runId, expectedVersion)
         .map(({ conversation_id }) => rowFor(actor, key, conversation_id)).filter(Boolean);
      if (matches.length !== 1) throw unavailable();
      const [row] = matches;
      const saved = db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?`)
         .get(row.id, actor, `${runId}-confirm`);
      const message = saved && JSON.parse(saved.payload), receipt = message?.receipt;
      if (message?.id === `${runId}-confirm` && message.role === 'host' && receipt?.offerDigest === offerDigest
           && ['UNSAVED', 'SAVED_UNCHECKED', 'CHECK_FAILED', 'CHECK_INCONCLUSIVE', 'CHECKED'].includes(receipt.status))
         return { ...readRow(actor, key, lease, row), recoveredConfirm: { runId, expectedVersion, receipt } };
      // A definite rejection has no receipt. Only the original, still-confirmable offer can settle it.
      if (!rejected || saved) throw unavailable();
       const snapshot = readRow(actor, key, lease, row), { conversation } = snapshot;
      if (conversation.runId !== runId || conversation.version !== expectedVersion || conversation.confirmation !== null
          || !conversation.canConfirm || conversation.offer?.digest !== offerDigest) throw unavailable();
      return { ...snapshot, recoveredConfirm: { runId, expectedVersion, receipt: null } };
    }, async wait(actor, targetKey, lease, discussionId) {
      access(actor, targetKey, lease);
      const row = selectedRow(actor, targetKey, discussionId);
      await live.get(row?.run_id)?.promise;
      return read(actor, targetKey, lease, discussionId);
    } }),
  };
}
