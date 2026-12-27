import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, transaction } from './data.mjs';
import { BEFORE_CREATE, digest, json } from './extension-catalog.mjs';
import { AuthoringError } from './authoring-provider.mjs';
import { clarificationTool, createAuthoringState, offerContext, retainsOffer, runAuthoringTurn } from './keir-authoring-agent.mjs';
import { authoringTranscript } from './authoring-transcript.mjs';
import { examineExamples } from './mini-app-examples.mjs';
import { authorizedSelectionHook, candidateArgs, canPrepareWith, miniAppAuthoringHandler, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { PREPARED_MINI_APP, validateScopedOperations } from './mini-app-preparation.mjs';

const teamDefinition = 'daymark.team-authoring/1';
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const version = value => Number.isSafeInteger(value) && value >= 0;
const draftMatches = (a, b) => a?.revisionId === b?.revisionId && a?.draftVersion === b?.draftVersion && a?.suiteDigest === b?.suiteDigest;
const conflict = () => new AppError(409, 'The saved discussion or draft changed. Read it before continuing.');
const unavailableDiscussion = () => Object.assign(new AppError(404, 'That Team discussion is unavailable.'), { code: 'DISCUSSION_UNAVAILABLE' });
const discussionRunning = row => ['RUNNING', 'CANCELLING'].includes(row?.status);
const digestToken = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const unusableSource = () => new AppError(422, 'This proposal could not be prepared from the saved material. Review it and revise your request.');
const unsettled = () => new AppError(409, 'Daymark cannot verify whether this proposal was saved. Check saved work before continuing.');
const savedStatuses = ['SAVED_UNCHECKED', 'CHECK_FAILED', 'CHECK_INCONCLUSIVE', 'CHECKED'];
const offerMessageId = row => `${row.run_id}-assistant`;
const retainedSource = offer => offer?.kind === PREPARED_MINI_APP && Array.isArray(offer.source?.programs)
  && offer.source.programs.length > 0 && Array.isArray(offer.source?.cases) && offer.source.cases.length > 0 && !!offer.source?.agreement;
function verificationWithdrawn(row, message) {
  const { withdrawnOffer, offerDiagnostic } = JSON.parse(row.state);
  return withdrawnOffer === message.id || ['EXAMPLES_FAILED', 'EXAMPLES_UNAVAILABLE'].includes(offerDiagnostic?.code);
}
// The first Team discussions stay readable. They can't start or confirm new work.
export function createTeamAuthoringTurns(options) { return createScopedAuthoringTurns(options); }

export function createScopedAuthoringTurns({ db, capability, access, live, availability, provider, reserve,
  recordDispatchResult, safeMessage, codeFor, shared, authoring }) {
  const definitionId = shared?.definitionId ?? teamDefinition, targetField = shared ? '$.targetKey' : '$.projectId';
  const canRecover = !!authoring?.compiler && canPrepareWith(authoring.adapter)
    && authoring.preparationPacket?.prepareCandidateTool(null)?.parameters?.properties?.candidate?.type === 'object';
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
  function offerReceipt(row, message, recovery = false) {
    if (!message.offer || message.role !== 'assistant' || !message.id.endsWith('-assistant')) return;
    const offerDigest = digest(json(message.offer));
    const originalConfirm = message.id.slice(0, -'-assistant'.length) + '-confirm';
    const saved = db.prepare(`SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
      AND json_extract(payload,'$.role')='host'
      AND (json_extract(payload,'$.receipt.offerMessageId')=? OR
        (message_id=? AND json_extract(payload,'$.receipt.offerMessageId') IS NULL))
      AND (? OR json_extract(payload,'$.receipt.offerDigest')=?) ORDER BY sequence DESC LIMIT 1`)
      .get(row.id, row.owner_id, message.id, originalConfirm, Number(recovery), offerDigest);
    const receipt = saved && JSON.parse(saved.payload).receipt;
    if (recovery && saved && receipt?.offerDigest !== offerDigest) throw unsettled();
    return receipt;
  }
  function latestOfferMessage(row) {
    const saved = db.prepare(`SELECT message_id,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
      AND json_extract(payload,'$.role')='assistant' AND json_type(payload,'$.offer')='object'
      ORDER BY sequence DESC LIMIT 1`).get(row.id, row.owner_id);
    const message = saved && JSON.parse(saved.payload);
    return message?.id === saved?.message_id ? message : undefined;
  }
  function unsavedHistoryOffer(row, actor, key, lease) {
    const message = latestOfferMessage(row);
    if (!message) return null;
    const receipt = offerReceipt(row, message);
    if (receipt && receipt.status !== 'UNSAVED') return null;
    const { id, offer, orderedExamples } = shared.message(actor, key, message);
    let canPrepareAgain = false;
    if (offer && canRecover && !discussionRunning(row) && !verificationWithdrawn(row, message) && retainedSource(message.offer)
        && message.offer.hostId === authoring.adapter.id) {
      try {
        const authorize = () => { access(actor, key, lease); return actor; };
        const snapshot = recoveryReceipt(row, message);
        canPrepareAgain = snapshot.saved === null && !!recoveryBase(actor, key, authorize, row, message.offer);
      } catch { /* Insufficient identity or changed work keeps history read-only. */ }
    }
    return offer ? { id, behavior: offer, orderedExamples, ...(canPrepareAgain && { recoveryDigest: digest(json(message.offer)) }) } : null;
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
           && { unsavedHistoryOffer: unsavedHistoryOffer(row, actor, projectId, lease) }) }
        : { ...view, messages: messagesFor(row), agreement: proposal?.agreement ?? null }),
    } };
  }

  function baseFor(actor, key, authorize, prior, prepared, fresh) {
    const saved = shared.authoringBase(actor, key, authorize, prepared);
    return fresh && saved.revisionId && saved.selectionRevisionId === null && !(prior && savedHere(prior)) ? { ...saved, fresh: true } : saved;
  }
  function preparationHandler({ packet, adapter, hostScope, catalog, described, isolation, base, baseRef, saved, check, checkExample = check }) {
    const { entries, snapshot } = JSON.parse(catalog);
    const { target, actor } = hostScope, compiler = authoring.compiler;
    return miniAppAuthoringHandler(packet, {
      compiler, target, base, hostId: adapter.id, snapshot: () => digest(catalog), isolation, isolationDigest: digest(json(isolation)),
      described: () => described, saved, names: () => adapter.names?.(hostScope),
      examine: (prepared, altered, { signal }) => examineExamples(packet, prepared, altered, { target, actor, adapter, isolation,
        compiler, signal, resolveDefinition: (model, entrypoint) => adapter.resolveDefinition({ ...hostScope, model, entrypoint }), check: checkExample }),
      check(candidate) {
        check();
        if (candidate.base !== baseRef || candidate.snapshot !== snapshot) throw new AuthoringError('STALE_CONTEXT');
      },
      resolveDefinition: (model, entrypoint) => resolvePublishedDefinition(adapter, hostScope, entries, model, entrypoint),
      validatePlan(programs, cases, view) {
        validateScopedOperations(cases, isolation, entries);
        adapter.validatePlan({ ...hostScope, programs, cases, view, base });
      },
    });
  }
  function recoveryReceipt(row, message) {
    const view = JSON.parse(row.view), receipt = offerReceipt(row, message, true) ?? null;
    const identity = digest(json(message.offer));
    let ledger = null;
    const ledgerOffer = view.offerMessageId ?? offerMessageId(row);
    if (view.confirmationDigest && ledgerOffer === message.id) {
      if (view.confirmationDigest !== identity) throw unsettled();
      ledger = view.confirmation;
      if (!ledger || !['UNSAVED', ...savedStatuses].includes(ledger.status)) throw unsettled();
    }
    const saved = [ledger, receipt].find(item => item && savedStatuses.includes(item.status)) ?? null;
    if (saved && token(saved.revisionId) && version(saved.draftVersion) && saved.draftVersion > 0) {
      if ([ledger, receipt].some(item => item && (item.status !== saved.status || item.revisionId !== saved.revisionId
        || item.draftVersion !== saved.draftVersion))) throw unsettled();
      return { saved };
    }
    const unsaved = item => item.status === 'UNSAVED' && item.revisionId === null && item.draftVersion === null;
    if (view.confirmationDigest && !ledger || receipt && !unsaved(receipt)
        || ledger && (!receipt || !unsaved(ledger))) throw unsettled();
    return { saved: null, receipt };
  }
  function recoveryBase(actor, key, authorize, row, offer) {
    const current = baseFor(actor, key, authorize, row, true, JSON.parse(row.state).freshStart === true);
    if (!current.hookSelections) return isDeepStrictEqual(current, offer.base) ? current : null;
    // Personal decisions depend on the affected hooks. An unrelated rule can be turned off independently.
    const hooks = offer.source.programs.map(program => program?.entrypoint);
    if (!offer.base?.hookSelections) {
      const { hookSelections, ...legacy } = current;
      return hooks.length === 1 && hooks[0] === BEFORE_CREATE && isDeepStrictEqual(legacy, offer.base) ? current : null;
    }
    const affected = ({ hookSelections, generation, selectionRevisionId, selectionPinsDigest, ...draft }) => ({
      ...draft, hooks: hooks.map(hook => hookSelections[hook]),
    });
    return hooks.every(hook => Object.hasOwn(current.hookSelections, hook) && Object.hasOwn(offer.base.hookSelections, hook))
      && isDeepStrictEqual(affected(current), affected(offer.base)) ? current : null;
  }

  // Reads of older discussions do not change the current discussion. Only opening or
  // explicitly resuming an editable discussion replaces the session's binding.
  const currentDiscussions = new Map(), preparingAgain = new Set();
  function chooseDiscussion(actor, key, lease, discussionId) {
    access(actor, key, lease);
    const id = selectedRow(actor, key, discussionId)?.id ?? null;
    const binding = { actor, key, id, token: randomUUID() };
    currentDiscussions.set(lease.sessionId, binding);
    return { id, token: binding.token };
  }
  async function prepareAgain(actor, key, input, lease, signal, discussionId) {
    access(actor, key, lease);
    if (!input || Object.keys(input).length !== 5 || !token(input.discussionId) || !token(input.messageId)
        || !version(input.expectedVersion) || !digestToken(input.offerDigest) || !token(input.token))
      throw new AppError(400, 'Use the exact saved proposal and current discussion.');
    const { adapter } = authoring;
    const authorize = () => {
      access(actor, key, lease);
      const current = currentDiscussions.get(lease.sessionId);
      if (signal?.aborted || current?.token !== input.token || current.actor !== actor || current.key !== key
          || current.id !== input.discussionId) throw conflict();
      return actor;
    };
    const read = () => readRow(actor, key, lease, selectedRow(actor, key, discussionId));
    function inspect() {
      authorize();
      const row = selectedRow(actor, key, discussionId);
      if (row?.id !== input.discussionId || row.version !== input.expectedVersion) throw conflict();
      const exact = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?')
        .get(row.id, actor, input.messageId);
      const message = exact && JSON.parse(exact.payload), offer = message?.offer;
      if (message?.id !== input.messageId || message.role !== 'assistant' || !message.id.endsWith('-assistant')
          || !offer || digest(json(offer)) !== input.offerDigest || offer.target !== key) throw conflict();
      const outcome = recoveryReceipt(row, message);
      if (outcome.saved) return { row, ...outcome };
       if (discussionRunning(row) || verificationWithdrawn(row, message)
          || latestOfferMessage(row)?.id !== message.id || shared.offerReady(actor, key, lease, row)) throw conflict();
      if (!canRecover || !retainedSource(offer) || offer.hostId !== adapter.id)
        throw unusableSource();
      const base = recoveryBase(actor, key, authorize, row, offer);
      if (!base) throw conflict();
      return { row, offer, base, ...outcome };
    }
    const openSaved = receipt => ({ ...read(), recoveredSavedOffer: shared.savedOffer(actor, key, authorize, receipt) });
    const entry = transaction(db, inspect);
    if (entry.saved) return openSaved(entry.saved);
    const { row, base, offer } = entry, runId = randomUUID();
    if (!version(row.version + 1) || preparingAgain.has(actor)) throw conflict();
    const hostScope = { actor, target: key, authorize };
    const packet = authoring.preparationFor?.(hostScope) ?? (authoring.preparationFor ? null : authoring.preparationPacket);
    if (!packet || offer.source.preparation && offer.source.preparation !== packet.manifestDigest) throw unusableSource();
    const environment = () => {
      const catalog = readAuthoringCatalog(adapter, hostScope), { entries, snapshot } = JSON.parse(catalog);
      const isolation = adapter.isolation(hostScope), described = packet.readHostSemantics(adapter.semantics?.(hostScope) ?? null, entries);
      if (!isolation || described.problem) throw unusableSource();
      return { catalog, snapshot, described, isolation };
    };
    let terminal, check, failure;
    preparingAgain.add(actor);
    try {
      const start = environment(), { catalog, snapshot, described, isolation } = start;
      check = () => {
        authorize();
        if (!isDeepStrictEqual(start, environment())) throw conflict();
      };
      const baseRef = digest(json({ id: row.id, runId, base, actor, key, sessionId: lease.sessionId }));
      const { agreement, programs, cases, view } = offer.source;
      const args = candidateArgs({ snapshot, base: baseRef, agreement, programs, cases, ...(view && { view }) }, packet.prepareCandidateTool(isolation, described.entries));
      const decoded = packet.readCandidate(args, isolation).candidate;
      // Conversion may change JSON formatting, but cannot silently drop source or expected facts.
      const comparable = list => list.map(program => ({ ...program, source: JSON.parse(program.source) }));
      if (!decoded || !isDeepStrictEqual([agreement, comparable(programs), cases, view],
        [decoded.agreement, comparable(decoded.programs), decoded.cases, decoded.view]))
        throw unusableSource();
      const prepare = preparationHandler({ packet, adapter, hostScope, catalog, described, isolation, base, baseRef, check,
        checkExample() {
          try { authorize(); } catch { throw new AuthoringError('STALE_CONTEXT'); }
        },
        saved: () => base.fresh ? [] : adapter.readPrior?.(hostScope)?.cases ?? [] });
      try { terminal = (await prepare.run(null, args, { signal })).event.terminal; }
      catch (cause) { if (!cause.fallback?.proposal) throw cause; terminal = cause.fallback; }
    } catch (cause) {
      failure = cause instanceof AppError ? cause : unusableSource();
    } finally {
      preparingAgain.delete(actor);
    }
    const saved = transaction(db, () => {
      const now = inspect();
      if (now.saved) return now.saved;
      if (now.row.run_id !== row.run_id || now.row.state !== row.state || now.row.view !== row.view || now.row.status !== row.status
          || now.row.cancel_requested !== row.cancel_requested || !isDeepStrictEqual(now.receipt, entry.receipt)) throw conflict();
      if (failure) throw failure;
      check();
      const proposal = { ...terminal.proposal, recoveryId: runId };
      const { generation, fresh, ...baseDraft } = base;
      append(row, `${runId}-assistant`, 'assistant', terminal.message, undefined, proposal);
      db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(row.id, actor, runId, digest(json(input)), runId, row.version + 1);
      db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,status='AWAITING_USER',cancel_requested=0,updated_at=?,state=?,view=?
        WHERE id=? AND owner_id=?`).run(row.version + 1, runId, Date.now(), JSON.stringify({
         ...JSON.parse(row.state), sessionId: lease.sessionId, base, baseDraft, handles: baseDraft, offerDiagnostic: undefined, withdrawnOffer: undefined,
      }), JSON.stringify({ proposal }), row.id, actor);
      return null;
    });
    return saved ? openSaved(saved) : read();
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
    const { adapter } = authoring;
    const authorize = () => { access(actor, projectId, lease); return actor; };
    const hostScope = { actor, target: projectId, authorize };
    const preparationPacket = authoring.preparationFor?.(hostScope) ?? (authoring.preparationFor ? null : authoring.preparationPacket);
    const instructions = preparationPacket?.instructions;
    const available = availability(Boolean(instructions));
    if (!available.available) throw new AppError(503, safeMessage(available.code));
    if (live.size >= 2 || [...live.values()].some(job => job.owner === actor || job.projectId === projectId))
      throw new AppError(429, safeMessage('AI_BUSY'));
    if (input.expectedVersion !== (prior?.version ?? 0) || ['RUNNING', 'CANCELLING'].includes(prior?.status)) throw conflict();
    const latestOffer = prior && latestOfferMessage(prior);
    const previousWithdrawal = latestOffer && verificationWithdrawn(prior, latestOffer) ? latestOffer.id : undefined;
    const pending = prior && !previousWithdrawal && shared.offerReady(actor, projectId, lease, prior) ? JSON.parse(prior.view) : null;
    const pendingMessageId = pending ? pending.offerMessageId ?? `${prior.run_id}-assistant` : undefined;
    const id = prior?.id ?? randomUUID(), runId = randomUUID(), controller = new AbortController();
    const readIsolation = () => { authorize(); return json(adapter.isolation?.(hostScope) ?? null); };
    const isolation = readIsolation(), isolationDeclarations = JSON.parse(isolation);
    const packet = authoring.compiler && canPrepareWith(adapter) && isolation !== 'null'
      ? preparationPacket : undefined;
    // A Team discussion started after its last rule was turned off does not revise that rule, however many messages it takes.
    // Once it saves a draft of its own, it revises that draft. The draft and selection versions are still checked every time.
    const freshStart = prior ? JSON.parse(prior.state).freshStart === true : !!packet && shared.startsFresh(actor, projectId, authorize);
    const readBase = () => baseFor(actor, projectId, authorize, prior, !!packet, freshStart);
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
        const { id, offer, receipt } = JSON.parse(payload);
        if (receipt?.revisionId && receipt.offerDigest) saved.add(receipt.offerDigest);
        if (!offer) continue;
        if (id === previousWithdrawal || offer.kind !== PREPARED_MINI_APP || offer.hostId !== adapter.id || saved.has(digest(json(offer)))
            || !canExport(offer.source, entries)) return null;
         const { agreement, programs, cases, view } = offer.source;
         return { agreement, programs, cases, ...(view && { view }) };
      }
      return null;
    };
    let catalogAtDiscovery, describedAtDiscovery, savedExamples = [], optionalIncluded = false, omitOptional = false;
    const meaningOf = described => json(described?.semantics ?? null);
    const scoped = {
      omitOptionalContext() {
        if (!optionalIncluded || omitOptional) return false;
        return omitOptional = true;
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
         const declarations = JSON.parse(catalog), described = preparationPacket && describe(declarations.entries), caseFacts = adapter.caseFacts?.(hostScope, input.text);
        if (describedAtDiscovery && meaningOf(describedAtDiscovery) !== meaningOf(described)) throw new AuthoringError('STALE_CONTEXT');
        describedAtDiscovery = described || undefined;
        const incomplete = described && (described.undescribed.events.length > 0 || described.undescribed.operations.length > 0);
        const saved = packet && !base.fresh && adapter.readPrior?.(hostScope);
        // The examples of an older draft can lack facts that are observed now. Its rules are still the base to revise.
        const prior = !saved || saved.unavailable === true ? null : [saved, { ...saved, cases: [], casesUnavailable: true }]
          .find(item => canExport(item, declarations.entries)) ?? null, priorUnavailable = !!saved && !prior;
         savedExamples = prior?.cases ?? [];
         const status = packet ? shared.authoringContext(actor, projectId, lease, base) : {};
         let liveRules;
         const liveSource = status.liveSource;
         if (liveSource && (!liveSource.isolationDigest || liveSource.isolationDigest === digest(isolation))
             && canExport(liveSource, described.entries)
             && !packet.undescribedUse(liveSource.programs, described.entries)) {
           // Only the human-facing review substitutes teammate display names.
            liveRules = packet.reviewPrograms(liveSource.programs, described.entries, described.semantics, undefined, liveSource.view).rules;
         }
        const facts = { ...declarations,
          ...(described && { entries: described.entries, semantics: described.semantics, ...(incomplete && { status: 'PARTIAL' }) }),
          ...(isolationDeclarations && { isolation: { ...isolationDeclarations, ...(caseFacts && { facts: caseFacts }) } }),
           ...(packet ? { base: baseRef, prior, selection: status.selection, draft: status.draft, ...(priorUnavailable && { priorUnavailable }),
             ...(status.liveDiffers && !liveRules && { liveRulesOmitted: true }) }
            : { preparation: 'UNAVAILABLE' }) };
        const unsavedProposal = packet && !priorUnavailable && readUnsaved(declarations.entries);
         const packed = offerContext(facts, { unsavedProposal: unsavedProposal || undefined, liveRules }, omitOptional);
        optionalIncluded = !!(packed.unsavedProposal || packed.liveRules);
        return packed;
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
    const encoded = ({ offerDiagnostic, carriedBase, providerFailure = previousFailure, withdrawnOffer = previousWithdrawal } = {}) => JSON.stringify({
       definitionId, targetKey: projectId, base: carriedBase ?? base, ...(freshStart && { freshStart }),
       sessionId: lease.sessionId, baseDraft: start, handles: state.handles, offerDiagnostic, providerFailure, withdrawnOffer });
    const row = { id, owner_id: actor };
    const transcriptRows = () => prior ? db.prepare(`SELECT payload FROM authoring_messages
      WHERE conversation_id=? AND owner_id=? ORDER BY sequence DESC`).iterate(prior.id, actor) : [];
    const transcript = facts => facts.priorUnavailable ? { messages: [], truncated: true }
      : authoringTranscript(transcriptRows(), offer => packet && offer.kind === PREPARED_MINI_APP
        && !(previousWithdrawal && isDeepStrictEqual(offer, latestOffer.offer))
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
    let handler, withdrawOffer = false;
    const prepareTool = packet && {
      invalidOfferCode: 'SHARED_OFFER_INVALID', retainOfferDiagnostic: true,
      async run(...args) {
        if (!catalogAtDiscovery) throw new AuthoringError('STALE_CONTEXT');
        handler ??= preparationHandler({ packet, adapter, hostScope, catalog: catalogAtDiscovery, described: describedAtDiscovery,
          isolation: isolationDeclarations, base, baseRef, saved: () => savedExamples,
          check() {
            if (!current() || !catalogCurrent() || json(base) !== json(scoped.base())) throw new AuthoringError('STALE_CONTEXT');
          },
          checkExample() { if (!current()) throw new AuthoringError('STALE_CONTEXT'); },
        });
        try { return await handler.run(...args); }
        catch (error) {
          if (!retainsOffer(error)) withdrawOffer = true;
          throw error;
        }
      },
    };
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
               .run(encoded({ providerFailure, withdrawnOffer: withdrawOffer ? latestOffer?.id : previousWithdrawal }), id, runId);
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
            const withdrawnOffer = newProposal ? null : withdrawOffer ? latestOffer?.id : previousWithdrawal;
            let carried = false;
            if (pending && packet && !newProposal && !withdrawnOffer && retainsOffer(result) && (accepted || cancelled)) {
              try { carried = shared.offerReady(actor, projectId, lease, prior); }
              catch { /* Losing the session stops carry, but must not stop finalization. */ }
            }
           const proposal = newProposal || (carried ? pending.proposal : undefined);
           const offerMessageId = carried ? pendingMessageId : undefined;
            const status = carried ? 'AWAITING_USER' : cancelled ? 'CANCELLED' : accepted ? result.status : 'BLOCKED';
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
           db.prepare('UPDATE authoring_conversations SET status=?,cancel_requested=?,updated_at=?,state=?,view=? WHERE id=? AND run_id=?')
               .run(status, carried ? 0 : saved.cancel_requested, Date.now(), encoded({ offerDiagnostic, withdrawnOffer, carriedBase: carried ? proposal.base : undefined,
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
    if (row && JSON.parse(row.view).proposal?.recoveryId) {
      const selected = currentDiscussions.get(lease.sessionId);
      if (selected?.actor !== actor || selected.key !== projectId || selected.id !== row.id) throw conflict();
    }
    if (shared) return shared.confirm({ actor, targetKey: projectId, input, lease, signal, row,
      current: () => row && rowFor(actor, projectId, row.id),
      read: () => read(actor, projectId, lease, discussionId === undefined ? undefined : row?.id), append });
    throw conflict(); // Its session ended with the earlier app.
  }
  return { read, turn, cancel, confirm,
    ...(!shared && { savedWork: (actor, projectId, lease) => savedWork(actor, projectId, lease, rowFor(actor, projectId)) }),
    ...(shared && { chooseDiscussion, prepareAgain, forgetDiscussion: sessionId => currentDiscussions.delete(sessionId),
      older(actor, key, before, lease, discussionId) {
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
