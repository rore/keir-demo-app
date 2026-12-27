import { randomUUID } from 'node:crypto';
import { AppError, transaction } from './data.mjs';
import { digest, json } from './extension-catalog.mjs';
import { AuthoringError } from './authoring-provider.mjs';
import { clarificationTool, createAuthoringState, runAuthoringTurn } from './keir-authoring-agent.mjs';
import { authoringTranscript } from './authoring-transcript.mjs';
import { examineExamples } from './mini-app-examples.mjs';
import { authorizedSelectionHook, canPrepareWith, miniAppAuthoringHandler, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { PREPARED_MINI_APP, validateScopedOperations } from './mini-app-preparation.mjs';

const teamDefinition = 'daymark.team-authoring/1';
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const version = value => Number.isSafeInteger(value) && value >= 0;
const draftMatches = (a, b) => a?.revisionId === b?.revisionId && a?.draftVersion === b?.draftVersion && a?.suiteDigest === b?.suiteDigest;
const conflict = () => new AppError(409, 'The saved discussion or draft changed. Read it before continuing.');
const unavailableDiscussion = () => Object.assign(new AppError(404, 'That Team discussion is unavailable.'), { code: 'DISCUSSION_UNAVAILABLE' });
// The first Team discussions stay readable. They can't start or confirm new work.
export function createTeamAuthoringTurns(options) { return createScopedAuthoringTurns(options); }

export function createScopedAuthoringTurns({ db, capability, access, live, availability, provider, reserve,
  recordDispatchResult, safeMessage, codeFor, shared, authoring }) {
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
  const savedHere = row => !!db.prepare(`SELECT 1 FROM authoring_messages WHERE conversation_id=? AND owner_id=?
    AND json_extract(payload,'$.receipt.revisionId') IS NOT NULL LIMIT 1`).get(row.id, row.owner_id);
  function append(row, id, role, text, receipt, offer) {
    if (!text) return;
    const sequence = db.prepare('SELECT coalesce(max(sequence),0)+1 AS n FROM authoring_messages WHERE conversation_id=?').get(row.id).n;
    db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)')
      .run(row.id, row.owner_id, sequence, id, JSON.stringify({ id, role, kind: 'text', text, ...(receipt && { receipt }), ...(offer && { offer }) }));
  }
  function offerReceipt(row, message) {
    if (!message.offer || message.role !== 'assistant' || !message.id.endsWith('-assistant')) return;
    const originalConfirm = message.id.slice(0, -'-assistant'.length) + '-confirm';
    const saved = db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
      AND json_extract(payload,'$.role')='host'
      AND (json_extract(payload,'$.receipt.offerMessageId')=? OR
        (message_id=? AND json_extract(payload,'$.receipt.offerMessageId') IS NULL))
      AND json_extract(payload,'$.receipt.offerDigest')=? ORDER BY sequence DESC LIMIT 1`)
      .get(row.id, row.owner_id, message.id, originalConfirm, digest(json(message.offer)));
    return saved && JSON.parse(saved.payload).receipt;
  }
  function unsavedHistoryOffer(row, actor, key) {
    const saved = db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
      AND json_extract(payload,'$.role')='assistant' AND json_type(payload,'$.offer')='object'
      ORDER BY sequence DESC LIMIT 1`).get(row.id, actor);
    const message = saved && JSON.parse(saved.payload);
    if (!message) return null;
    const receipt = offerReceipt(row, message);
    if (receipt && receipt.status !== 'UNSAVED') return null;
    const { id, offer, orderedExamples } = shared.message(actor, key, message);
    return offer ? { id, behavior: offer, orderedExamples } : null;
  }
  function page(row, actor, key, before) {
    if (before !== undefined && (!version(before) || before === 0 || !db.prepare(
      'SELECT 1 FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND sequence=?').get(row.id, actor, before))) throw conflict();
    const rows = db.prepare(`SELECT sequence,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND sequence<?
      ORDER BY sequence DESC LIMIT 21`).all(row.id, actor, before ?? Number.MAX_SAFE_INTEGER);
    const messages = [];
    // Leave space for the cursor, wrapper, and separators in the encoded page.
    let size = 64;
    for (const { sequence, payload } of rows.slice(0, 20)) {
      const message = JSON.parse(payload);
      const item = { sequence, ...shared.message(actor, key, message, offerReceipt(row, message)) };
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
    const { proposal, ...view } = JSON.parse(row.view), step = row.status === 'RUNNING' && live.get(row.run_id)?.step;
    const projected = shared?.readView(actor, projectId, lease, proposal, view, row);
    return { availability: availability(), ...compatibility, conversation: {
      id: row.id, version: row.version, status: row.status, runId: row.run_id,
      ...(shared ? { code: view.code, ...page(row, actor, projectId),
        ...(step && { progress: { step, elapsedMs: Math.max(0, Date.now() - row.updated_at) } }),
         ...projected, ...(!projected.offer && (!view.confirmationDigest || projected.confirmation?.status === 'UNSAVED')
           && (view.offerMessageId || !['RUNNING', 'CANCELLING'].includes(row.status))
           && { unsavedHistoryOffer: unsavedHistoryOffer(row, actor, projectId) }) }
        : { ...view, messages: messagesFor(row), agreement: proposal?.agreement ?? null }),
    } };
  }

  async function turn(actor, projectId, input, lease, { discussionId } = {}) {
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
    if (!shared) throw new AppError(409, 'Start a new customization in Shared Studio.');
    const { instructions, preparationPacket, adapter } = authoring;
    const available = availability(Boolean(instructions));
    if (!available.available) throw new AppError(503, safeMessage(available.code));
    if (live.size >= 2 || [...live.values()].some(job => job.owner === actor || job.projectId === projectId))
      throw new AppError(429, safeMessage('AI_BUSY'));
    if (input.expectedVersion !== (prior?.version ?? 0) || ['RUNNING', 'CANCELLING'].includes(prior?.status)) throw conflict();
    const pending = prior && shared.offerReady(actor, projectId, lease, prior) ? JSON.parse(prior.view) : null;
    const pendingMessageId = pending ? pending.offerMessageId ?? `${prior.run_id}-assistant` : undefined;
    const id = prior?.id ?? randomUUID(), runId = randomUUID(), controller = new AbortController();
    const authorize = () => { access(actor, projectId, lease); return actor; };
    const hostScope = { actor, target: projectId, authorize };
    const readIsolation = () => { authorize(); return json(adapter.isolation?.(hostScope) ?? null); };
    const isolation = readIsolation(), isolationDeclarations = JSON.parse(isolation);
    const packet = authoring.compiler && canPrepareWith(adapter) && isolation !== 'null'
      ? preparationPacket : undefined;
    // A Team discussion started after its last rule was turned off does not revise that rule, however many messages it takes.
    // Once it saves a draft of its own, it revises that draft. The draft and selection versions are still checked every time.
    const freshStart = prior ? JSON.parse(prior.state).freshStart === true : !!packet && shared.startsFresh(actor, projectId, authorize);
    const readBase = () => {
      const saved = shared.authoringBase(actor, projectId, authorize, !!packet);
      return freshStart && saved.revisionId && saved.selectionRevisionId === null && !(prior && savedHere(prior)) ? { ...saved, fresh: true } : saved;
    };
    const readCatalog = () => readAuthoringCatalog(adapter, hostScope);
    // The assistant gets only what the host has described. An undescribed event or operation stays out of its catalog.
    const describe = entries => {
      const described = preparationPacket.readHostSemantics(adapter.semantics?.(hostScope) ?? null, entries);
      if (described.problem) throw new AuthoringError('HOST_RESULT_INVALID');
      return described;
    };
    // Only narrows the tool's choices. Discovery reports an unreadable catalog, and preparation still resolves every model.
    const publishedEntries = () => { try { return describe(JSON.parse(readCatalog()).entries).entries; } catch { return []; } };
    const publishedSnapshot = () => { try { return JSON.parse(readCatalog()).snapshot; } catch { return undefined; } };
    const canExport = (saved, entries) => {
      try {
        validateScopedOperations(saved.cases, isolationDeclarations, entries);
        return saved.programs.every(({ model, entrypoint }) => !!resolvePublishedDefinition(adapter, hostScope, entries, model, entrypoint));
      } catch { return false; }
    };
    // The latest proposal in this discussion that no confirmation saved. It informs the next request;
    // the saved draft stays the only base a new proposal can revise.
    const readUnsaved = entries => {
      const saved = new Set();
      for (const { payload } of transcriptRows()) {
        const { offer, receipt } = JSON.parse(payload);
        if (receipt?.revisionId && receipt.offerDigest) saved.add(receipt.offerDigest);
        if (!offer) continue;
        if (offer.kind !== PREPARED_MINI_APP || offer.hostId !== adapter.id || saved.has(digest(json(offer)))
            || !canExport(offer.source, entries)) return null;
        const { agreement, programs, cases } = offer.source;
        return { agreement, programs, cases };
      }
      return null;
    };
    let catalogAtDiscovery, describedAtDiscovery, savedExamples = [], unsavedIncluded = false, omitUnsaved = false;
    const meaningOf = described => json(described?.semantics ?? null);
    const scoped = {
      omitOptionalContext() {
        if (!unsavedIncluded || omitUnsaved) return false;
        return omitUnsaved = true;
      },
      base: readBase,
      readDraft() {
        const { generation, fresh, ...draft } = readBase();
        return draft;
      },
      discover() {
        const catalog = readCatalog();
        if (catalogAtDiscovery !== undefined && catalogAtDiscovery !== catalog) throw new AuthoringError('STALE_CONTEXT');
        catalogAtDiscovery = catalog;
        const declarations = JSON.parse(catalog), described = preparationPacket && describe(declarations.entries), caseFacts = adapter.caseFacts?.(hostScope);
        if (describedAtDiscovery && meaningOf(describedAtDiscovery) !== meaningOf(described)) throw new AuthoringError('STALE_CONTEXT');
        describedAtDiscovery = described || undefined;
        const incomplete = described && (described.undescribed.events.length > 0 || described.undescribed.operations.length > 0);
        const saved = packet && !base.fresh && adapter.readPrior?.(hostScope);
        // The examples of an older draft can lack facts that are observed now. Its rules are still the base to revise.
        const prior = !saved || saved.unavailable === true ? null : [saved, { ...saved, cases: [], casesUnavailable: true }]
          .find(item => canExport(item, declarations.entries)) ?? null, priorUnavailable = !!saved && !prior;
        savedExamples = prior?.cases ?? [];
        const facts = { ...declarations,
          ...(described && { entries: described.entries, semantics: described.semantics, ...(incomplete && { status: 'PARTIAL' }) }),
          ...(isolationDeclarations && { isolation: { ...isolationDeclarations, ...(caseFacts && { facts: caseFacts }) } }),
          ...(packet ? { base: baseRef, prior, ...(priorUnavailable && { priorUnavailable }) }
            : { preparation: 'UNAVAILABLE' }) };
        const unsavedProposal = packet && !priorUnavailable && readUnsaved(declarations.entries);
        if (!unsavedProposal) return facts;
        const complete = { ...facts, unsavedProposal };
        unsavedIncluded = !omitUnsaved && Buffer.byteLength(json(complete)) <= 98304;
        return unsavedIncluded ? complete : { ...facts, unsavedProposalOmitted: true };
      },
    };
    const start = scoped.readDraft();
    if (start.draftVersion !== input.expectedDraftVersion) throw conflict();
    const state = createAuthoringState({ ownerId: actor, sessionId: lease.sessionId, conversationId: id, runId });
    Object.assign(state, { version: input.expectedVersion, definitionId, projectId, handles: start, baseDraft: start });
    const base = scoped.base();
    const baseRef = packet && digest(json({ id, runId, base, actor, projectId, sessionId: lease.sessionId }));
    // Keep the latest HTTP or transport failure in private state without a schema change.
    const previousFailure = prior ? JSON.parse(prior.state).providerFailure : undefined;
     const encoded = ({ offerDiagnostic, carriedBase, providerFailure = previousFailure } = {}) => JSON.stringify({
       definitionId, targetKey: projectId, base: carriedBase ?? base, ...(freshStart && { freshStart }),
      sessionId: lease.sessionId, baseDraft: start, handles: state.handles, offerDiagnostic, providerFailure });
    const row = { id, owner_id: actor };
    const transcriptRows = () => prior ? db.prepare(`SELECT payload FROM authoring_messages
      WHERE conversation_id=? AND owner_id=? ORDER BY sequence DESC`).iterate(prior.id, actor) : [];
    const transcript = facts => facts.priorUnavailable ? { messages: [], truncated: true }
      : authoringTranscript(transcriptRows(), offer => packet && offer.kind === PREPARED_MINI_APP
        && offer.hostId === adapter.id && canExport(offer.source, JSON.parse(catalogAtDiscovery).entries));
    const ctx = { owner: actor, projectId, id, runId, lease, controller, admitted: false, tracked: new Set(),
      ...(projectId.startsWith('PERSONAL:') && { extensionId: projectId.slice('PERSONAL:'.length) }) };
     const currentRow = () => rowFor(actor, projectId, id);
    const ownsRun = saved => saved?.id === id && saved.run_id === runId && saved.version === state.version;
    const current = () => {
      if (controller.signal.aborted) return false;
      try { authorize(); } catch { return false; }
      const saved = currentRow();
      return ctx.admitted ? ownsRun(saved) && JSON.parse(saved.state).sessionId === lease.sessionId && saved.cancel_requested === 0
         : (saved?.version ?? 0) === input.expectedVersion && (prior ? saved?.id === prior.id
           : fresh || !rowFor(actor, projectId)) && draftMatches(start, scoped.readDraft())
           && json(base) === json(scoped.base());
    };
    const catalogCurrent = () => {
      if (catalogAtDiscovery === undefined) return true;
      try {
        return readCatalog() === catalogAtDiscovery && readIsolation() === isolation
          && (!describedAtDiscovery || meaningOf(describe(JSON.parse(catalogAtDiscovery).entries)) === meaningOf(describedAtDiscovery));
      }
      catch { return false; }
    };
    const prepareTool = packet && miniAppAuthoringHandler(packet, {
      compiler: authoring.compiler, target: projectId, base, hostId: adapter.id,
      snapshot: () => digest(catalogAtDiscovery), isolation: isolationDeclarations, isolationDigest: digest(isolation),
      // The proposal rests on what the assistant was shown, and catalogCurrent stops the turn when that changes.
      described: () => describedAtDiscovery,
      saved: () => savedExamples,
      names: () => adapter.names?.(hostScope),
      examine: (prepared, altered, { signal }) => examineExamples(packet, prepared, altered, { target: projectId, actor, adapter, isolation: isolationDeclarations,
        compiler: authoring.compiler, signal, resolveDefinition: (model, entrypoint) => adapter.resolveDefinition({ ...hostScope, model, entrypoint }),
        check() { if (!current()) throw new AuthoringError('STALE_CONTEXT'); } }),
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
     const context = { ownerId: actor, sessionId: lease.sessionId, conversationId: id, runId, current: () => current() && catalogCurrent(),
       checkpoint(value) {
         const allowed = transaction(db, () => {
           if (!current()) throw new AuthoringError('STALE_CONTEXT');
          const cp = value.checkpoint;
          if (cp.phase === 'ADMIT') {
            const now = Date.now();
             if (prior) db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,status='RUNNING',cancel_requested=0,
               updated_at=?,state=?,view=? WHERE id=? AND owner_id=?`)
               .run(value.version, runId, now, encoded(), JSON.stringify({ offerMessageId: pendingMessageId }), id, actor);
            else db.prepare(`INSERT INTO authoring_conversations
              (id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
              VALUES (?,?,?,?,?,'RUNNING',0,?,?,'[]','{}',?)`).run(id, actor, input.operationId, value.version, runId, now, encoded(), now);
            db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(id, actor, input.operationId, hash, runId, value.version);
            append(row, input.operationId, 'user', input.text);
          } else if (cp.phase === 'DISPATCH') {
             if (cp.kind === 'provider' && !catalogCurrent()) throw new AuthoringError('STALE_CONTEXT');
             const micros = cp.kind === 'provider' ? reserve() : 0;
             if (micros === false) return false;
            db.prepare('INSERT INTO authoring_dispatches VALUES (?,?,?,?,?,?,?,NULL,NULL)')
              .run(id, actor, runId, cp.ordinal, cp.kind, cp.callId ?? null, micros);
          } else if (cp.phase === 'RESULT') {
             recordDispatchResult(id, actor, runId, cp, cp.kind === 'provider' && native.takeEstimate());
            const providerFailure = cp.providerFailure && { runId, ordinal: cp.ordinal, ...cp.providerFailure };
            db.prepare('UPDATE authoring_conversations SET state=? WHERE id=? AND run_id=?')
              .run(encoded({ providerFailure }), id, runId);
          }
         });
         if (allowed === false) return false;
        const { phase, kind } = value.checkpoint;
        if (phase === 'ADMIT') ctx.admitted = true;
        // What the person sees while waiting. Only the running process knows it, so it is not saved.
        // A second request to the assistant is always the one correction.
        if (phase === 'DISPATCH') ctx.step = kind === 'provider' ? ctx.step ? 'FIXING' : 'WRITING' : ctx.step === 'FIXING' ? 'RECHECKING' : 'CHECKING';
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
           if (!catalogCurrent()) throw new AuthoringError('STALE_CONTEXT');
           return native.complete(value);
         }) },
           host: scoped, tools: [clarificationTool, ...(packet ? [packet.prepareCandidateTool(isolationDeclarations, publishedEntries(), { snapshot: publishedSnapshot(), base: baseRef })] : [])],
           maxProviderCalls: 2, maxRepairs: 1, requireDiagnosedRepair: true,
           hostTools: packet ? { prepare_candidate: prepareTool } : {}, context, state,
           instructions, discoverBeforeReply: true, transcript,
           input: { id: input.operationId, expectedVersion: input.expectedVersion, text: input.text }, signal: controller.signal });
        await Promise.allSettled([...ctx.tracked]);
        if (!ctx.admitted) throw new AppError(409, safeMessage(codeFor(result.code)));
        transaction(db, () => {
          const saved = currentRow();
          if (!ownsRun(saved)) return;
          const cancelled = saved.cancel_requested === 1 || controller.signal.aborted;
          const accepted = !cancelled && current() && catalogCurrent() && draftMatches(state.handles, scoped.readDraft())
            && json(base) === json(scoped.base());
           const code = cancelled ? 'CANCELLED' : !accepted ? 'STALE_CONTEXT' : result.code ? codeFor(result.code) : null;
           const newProposal = accepted && packet ? result.proposal : undefined;
           const carried = pending && packet && !code && !newProposal && result.message
             && ['IDLE', 'AWAITING_USER'].includes(result.status) && shared.offerReady(actor, projectId, lease, prior);
           const proposal = newProposal || (carried ? pending.proposal : undefined);
           const offerMessageId = carried ? pendingMessageId : undefined;
           const status = cancelled ? 'CANCELLED' : carried ? 'AWAITING_USER' : accepted ? result.status : 'BLOCKED';
            const diagnostic = result.diagnostics?.[0];
             let offerDiagnostic;
             if (packet && projectId.startsWith('PERSONAL:') && diagnostic?.code === 'SELECTION_OCCUPIED') {
               if (accepted && catalogAtDiscovery && code === 'SHARED_OFFER_INVALID'
                   && diagnostic.path?.startsWith('/selection/')) {
                 const hook = diagnostic.path.slice('/selection/'.length);
                 if (authorizedSelectionHook(hook, base.hookSelections, JSON.parse(catalogAtDiscovery).entries))
                   offerDiagnostic = { code: diagnostic.code, hook };
               }
             } else if (['SHARED_OFFER_INVALID', 'PROVIDER_REPLY_BODY_INTERRUPTED'].includes(code)) offerDiagnostic = diagnostic;
           const text = code ? safeMessage(code) : accepted ? result.message?.slice(0, 8192) : null;
           append(row, `${runId}-assistant`, 'assistant', text, undefined, newProposal);
          db.prepare(`UPDATE authoring_dispatches SET outcome='UNKNOWN' WHERE conversation_id=? AND owner_id=? AND run_id=? AND outcome IS NULL`).run(id, actor, runId);
          db.prepare('UPDATE authoring_conversations SET status=?,updated_at=?,state=?,view=? WHERE id=? AND run_id=?')
             .run(status, Date.now(), encoded({ offerDiagnostic, carriedBase: carried ? proposal.base : undefined,
               providerFailure: JSON.parse(saved.state).providerFailure }),
               JSON.stringify({ code, proposal, offerMessageId }), id, runId);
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
    throw conflict(); // Its session ended with the earlier app.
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
