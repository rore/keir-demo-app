import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, transaction } from './data.mjs';
import { BEFORE_CREATE, digest, json } from './extension-catalog.mjs';
import { AuthoringError } from './authoring-provider.mjs';
import { checkEditOffer, clarificationTool, createAuthoringState, describedCatalog, normalizeSendOptions, offerContext, runAuthoringTurn } from './keir-authoring-agent.mjs';
import { authoringTranscript } from './authoring-transcript.mjs';
import { examineExamples } from './mini-app-examples.mjs';
import { authorizedSelectionHook, candidateArgs, canPrepareWith, miniAppAuthoringHandler, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { proposalPreparationMatches } from './preparation-packet.mjs';
import { PREPARED_MINI_APP, validateScopedOperations } from './mini-app-preparation.mjs';
import { taskViewDisplaySemantics } from './host-semantics.mjs';
import { reviewProjectPresentation, unavailableReviewProject } from './personal-review.mjs';

const teamDefinition = 'daymark.team-authoring/1';
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const closedFirstTurn = 'daymark.first-turn/closed';
const version = value => Number.isSafeInteger(value) && value >= 0;
const draftMatches = (a, b) => a?.revisionId === b?.revisionId && a?.draftVersion === b?.draftVersion && a?.suiteDigest === b?.suiteDigest;
const conflict = () => new AppError(409, 'The saved discussion or draft changed. Read it before continuing.');
const unavailableDiscussion = key => Object.assign(new AppError(404,
  key.startsWith('TEAM:') ? 'That Team discussion is unavailable.' : 'That discussion is unavailable.'),
  { code: 'DISCUSSION_UNAVAILABLE' });
const discussionRunning = row => ['RUNNING', 'CANCELLING'].includes(row?.status);
const digestToken = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const unusableSource = () => new AppError(422, 'This proposal could not be prepared from the saved material. Review it and revise your request.');
const unsettled = () => new AppError(409, 'Daymark cannot verify whether this proposal was saved. Check saved work before continuing.');
const savedStatuses = ['SAVED_UNCHECKED', 'CHECK_FAILED', 'CHECK_INCONCLUSIVE', 'CHECKED'];
const offerMessageId = row => `${row.run_id}-assistant`;
const retainedSource = offer => offer?.kind === PREPARED_MINI_APP && Array.isArray(offer.source?.programs)
  && offer.source.programs.length > 0 && Array.isArray(offer.source?.cases) && offer.source.cases.length > 0 && !!offer.source?.agreement;
function shownEdit(value) {
  if (!value || typeof value !== 'object' || !['proposal', 'draft', 'live'].includes(value.kind)
      || Object.keys(value).some(key => !['kind', 'id', 'offerDigest'].includes(key))
      || !(value.kind === 'proposal' ? digestToken(value.id) && value.offerDigest === value.id : token(value.id))
      || (Object.hasOwn(value, 'offerDigest') && !digestToken(value.offerDigest)))
    throw new AppError(400, 'Use the exact displayed proposal, draft or Live version.');
  return { kind: value.kind, id: value.id, ...(value.offerDigest && { offerDigest: value.offerDigest }) };
}
function shownTool(tool) {
  const text = { type: 'string' };
  const keys = ['kind', 'id', 'quote', 'change', 'includeProjects', 'excludeProjects', 'changeDefaults'];
  const projects = { type: 'array', maxItems: 8, items: text };
  const change = { type: 'object', additionalProperties: false, required: keys, properties: {
    kind: { type: 'string', enum: ['proposal', 'draft', 'live'] }, id: text, quote: text, change: text,
    includeProjects: projects, excludeProjects: projects, changeDefaults: { type: 'boolean' },
  } };
  return { ...tool, parameters: { ...tool.parameters,
    properties: { ...tool.parameters.properties, change },
    required: [...tool.parameters.required, 'change'] } };
}
function shownChange(claim, source, text, references) {
  const reject = () => { throw new AuthoringError('INVALID_TOOL_ARGUMENTS'); };
  if (!claim || Object.keys(claim).length !== 7 || claim.kind !== source.kind || claim.id !== source.id
      || typeof claim.quote !== 'string' || !claim.quote.trim() || !text.includes(claim.quote)
      || typeof claim.change !== 'string' || !claim.change.trim()
      || Buffer.byteLength(claim.change) > 1024 || typeof claim.changeDefaults !== 'boolean'
      || !Array.isArray(claim.includeProjects) || !Array.isArray(claim.excludeProjects)) reject();
  const { includeProjects, excludeProjects } = claim;
  const ids = [...includeProjects, ...excludeProjects], original = source.params?.excludedProjects;
  if (!ids.length) return source.params ?? undefined;
  const matched = references?.(claim.quote);
  if (!original || matched?.tooMany || new Set(ids).size !== ids.length || ids.length > 8
      || ids.some(id => !matched?.matched.some(project => project.projectId === id))) reject();
  const next = [...original.filter(id => !includeProjects.includes(id)), ...excludeProjects.filter(id => !original.includes(id))];
  if (next.length > 8 || isDeepStrictEqual(original, next)) reject();
  return { ...source.params, excludedProjects: next };
}

// Local settings stay in the exact server-side edit base. A later Send may
// describe the deployed mode and exclusions without sharing private search terms.
function providerReviewSource(source) {
  if (!source?.params || !Object.hasOwn(source.params, 'terms')) return source;
  const { terms: _privateTerms, ...params } = source.params;
  return { ...source, params, searchTermsNote: 'Current search terms are private and omitted. The program defaults may be out of date. Do not report them as current terms.' };
}
function verificationWithdrawn(row, message) {
  const { withdrawnOffer, offerDiagnostic } = JSON.parse(row.state);
  // Old rows sometimes recorded withdrawal only as a diagnostic.
  return withdrawnOffer === message.id || withdrawnOffer === undefined
    && ['EXAMPLES_FAILED', 'EXAMPLES_UNAVAILABLE'].includes(offerDiagnostic?.code);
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
  function requireDiscussions(actor, key) {
    if (!shared?.allowsDiscussions(actor, key)) throw new AppError(400, 'Choose a Team or Task view discussion.');
  }
  function selectedRow(actor, key, id) {
    if (id === undefined) return rowFor(actor, key);
    requireDiscussions(actor, key);
    if (id === 'new') return undefined;
    if (!token(id)) throw new AppError(400, 'Choose an exact discussion.');
    const row = rowFor(actor, key, id);
    if (!row) throw unavailableDiscussion(key);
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
  function append(row, id, role, text, receipt, offer, failedRequestId, rejection, undoReceipt, decisionReceipt, correctionExplanation) {
    if (!text) return;
    const sequence = db.prepare('SELECT coalesce(max(sequence),0)+1 AS n FROM authoring_messages WHERE conversation_id=?').get(row.id).n;
    db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)')
      .run(row.id, row.owner_id, sequence, id, JSON.stringify({ id, role, kind: 'text', text,
        ...(receipt && { receipt }), ...(offer && { offer }), ...(failedRequestId && { failedRequestId }), ...(rejection && { rejection }),
         ...(undoReceipt && { undoReceipt }), ...(decisionReceipt && { decisionReceipt }),
         ...(correctionExplanation && { correctionExplanation }) }));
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
    const { suggestions } = JSON.parse(row.state);
    if (suggestions) return pointedOffer(row, suggestions.current);
    const saved = db.prepare(`SELECT message_id,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
      AND json_extract(payload,'$.role')='assistant' AND json_type(payload,'$.offer')='object'
      ORDER BY sequence DESC LIMIT 1`).get(row.id, row.owner_id);
    const message = saved && JSON.parse(saved.payload);
    return message?.id === saved?.message_id ? message : undefined;
  }
  function pointedOffer(row, pointer) {
    if (!pointer) return undefined;
    const saved = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?')
      .get(row.id, row.owner_id, pointer.messageId);
    const message = saved && JSON.parse(saved.payload);
    if (message?.role === 'assistant' && message.id === pointer.messageId && message.offer
        && digest(json(message.offer)) === pointer.digest) return message;
    return undefined;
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
    const { suggestions, freshStart } = JSON.parse(row.state);
    const freshTeamStart = freshStart === true && !savedHere(row);
    return { availability: availability(), ...compatibility, conversation: {
      id: row.id, version: row.version, status: row.status, runId: row.run_id,
      ...(shared ? { code: view.code, ...page(row, actor, projectId),
        ...(step && { progress: { step, elapsedMs: Math.max(0, Date.now() - row.updated_at) } }),
          ...projected, ...(freshTeamStart && { freshTeamStart: true }), ...(projected.offer && suggestions?.previous && !view.confirmationDigest
           && suggestions.current?.digest === projected.offer.digest && { canUndoSuggestion: true }),
         ...(!projected.offer && (!view.confirmationDigest || projected.confirmation?.status === 'UNSAVED')
           && (view.offerMessageId || !['RUNNING', 'CANCELLING'].includes(row.status))
           && { unsavedHistoryOffer: unsavedHistoryOffer(row, actor, projectId, lease) }) }
        : { ...view, messages: messagesFor(row), agreement: proposal?.agreement ?? null }),
    } };
  }

  function baseFor(actor, key, authorize, prior, prepared, fresh) {
    const saved = shared.authoringBase(actor, key, authorize, prepared);
    return fresh && saved.revisionId && saved.selectionRevisionId === null && !(prior && savedHere(prior)) ? { ...saved, fresh: true } : saved;
  }
  function preparationHandler({ packet, adapter, hostScope, catalog, described, isolation, base, baseRef, saved, editSource,
    params = editSource?.params ?? undefined, check, checkExample = check, exampleClock }) {
    const { entries, snapshot } = JSON.parse(catalog);
    const { target, actor } = hostScope, compiler = authoring.compiler;
    return miniAppAuthoringHandler(packet, {
      compiler, target, base, hostId: adapter.id, snapshot: () => digest(catalog), isolation, isolationDigest: digest(json(isolation)),
      described: () => described, saved, names: () => adapter.names?.(hostScope),
      params, ...(editSource && { comparison: () => editSource.cases }),
      examine: (prepared, altered, { signal }) => examineExamples(packet, prepared, altered, { target, actor, adapter, isolation,
        compiler, signal, exampleClock, resolveDefinition: (model, entrypoint) => adapter.resolveDefinition({ ...hostScope, model, entrypoint }), check: checkExample }),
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
    const { freshStart } = JSON.parse(row.state);
    const current = baseFor(actor, key, authorize, row, true, freshStart === true && offer.base?.fresh === true);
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
     if (!packet || (packet.reviewDependencies || offer.source.view || offer.source.preparation !== undefined)
          && !proposalPreparationMatches(packet, offer.source)) throw unusableSource();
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
       const { agreement, programs, cases, view, params } = offer.source;
      const args = candidateArgs({ snapshot, base: baseRef, agreement, programs, cases, ...(view && { view }) }, packet.prepareCandidateTool(isolation, described.entries));
      const decoded = packet.readCandidate(args, isolation, described.entries).candidate;
      // Conversion may change JSON formatting, but cannot silently drop source or expected facts.
      const comparable = list => list.map(program => ({ ...program, source: JSON.parse(program.source) }));
      if (!decoded || !isDeepStrictEqual([agreement, comparable(programs), cases, view],
        [decoded.agreement, comparable(decoded.programs), decoded.cases, decoded.view]))
        throw unusableSource();
       const prepare = preparationHandler({ packet, adapter, hostScope, catalog, described, isolation, base, baseRef, check, params,
        checkExample() {
          try { authorize(); } catch { throw new AuthoringError('STALE_CONTEXT'); }
        },
        saved: () => base.fresh ? [] : adapter.readPrior?.(hostScope)?.cases ?? [] });
       try { terminal = (await prepare.run(null, args, { signal })).event.terminal; }
       catch (cause) { if (!cause.fallback?.proposal) throw cause; terminal = cause.fallback; }
       if (!isDeepStrictEqual(terminal.proposal.source.params, params)) throw unusableSource();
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
       const state = JSON.parse(row.state), pointer = state.suggestions?.current;
       const suggestions = pointer && { ...state.suggestions,
         current: { ...pointer, messageId: `${runId}-assistant`, digest: digest(json(proposal)) } };
      const { generation, fresh, ...baseDraft } = base;
      append(row, `${runId}-assistant`, 'assistant', terminal.message, undefined, proposal);
      db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(row.id, actor, runId, digest(json(input)), runId, row.version + 1);
      db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,status='AWAITING_USER',cancel_requested=0,updated_at=?,state=?,view=?
        WHERE id=? AND owner_id=?`).run(row.version + 1, runId, Date.now(), JSON.stringify({
           ...state, sessionId: lease.sessionId, base, baseDraft, handles: baseDraft, offerDiagnostic: undefined,
            preparationRejections: undefined, withdrawnOffer: undefined, edit: pointer?.edit, suggestions,
      }), JSON.stringify({ proposal }), row.id, actor);
      return null;
    });
    return saved ? openSaved(saved) : read();
  }

  function undoSuggestion(actor, key, input, lease, discussionId) {
    access(actor, key, lease);
    if (!input || Object.keys(input).length !== 4 || !token(input.operationId) || !token(input.runId)
        || !version(input.expectedVersion) || !digestToken(input.offerDigest))
      throw new AppError(400, 'Use the exact current suggestion.');
    const hash = digest(json({ undoSuggestion: [input.runId, input.expectedVersion, input.offerDigest] }));
    const undoReceipt = transaction(db, () => {
      const row = selectedRow(actor, key, discussionId);
      if (!row) throw conflict();
      const replay = db.prepare('SELECT conversation_id,body_hash FROM authoring_operations WHERE owner_id=? AND operation_id=?')
        .get(actor, input.operationId);
      if (replay) {
        if (replay.conversation_id !== row.id || replay.body_hash !== hash) throw conflict();
        const saved = db.prepare('SELECT payload FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND message_id=?')
          .get(row.id, actor, input.operationId);
        const receipt = saved && JSON.parse(saved.payload).undoReceipt;
        if (!receipt) throw conflict();
        return receipt;
      }
      const state = JSON.parse(row.state), view = JSON.parse(row.view), { suggestions } = state;
      const current = pointedOffer(row, suggestions?.current), previous = pointedOffer(row, suggestions?.previous);
      if (row.run_id !== input.runId || row.version !== input.expectedVersion || !version(row.version + 1)
          || !current || !previous || suggestions.current.digest !== input.offerDigest
          || view.confirmationDigest || !view.proposal || digest(json(view.proposal)) !== input.offerDigest
          || offerReceipt(row, previous) || verificationWithdrawn(row, previous)
          || !shared.offerReady(actor, key, lease, row)) throw conflict();
      const nextState = { ...state, edit: suggestions.previous.edit, base: previous.offer.base,
        suggestions: { current: suggestions.previous }, offerDiagnostic: undefined, withdrawnOffer: null };
      const nextView = { proposal: previous.offer, offerMessageId: previous.id };
      if (!shared.offerReady(actor, key, lease, { ...row, state: json(nextState), view: json(nextView) })) throw conflict();
      const runId = randomUUID(), nextVersion = row.version + 1;
      const receipt = { operationId: input.operationId, version: nextVersion, offerDigest: suggestions.previous.digest };
      db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,?)').run(row.id, actor, input.operationId, hash, runId, nextVersion);
      append(row, input.operationId, 'host', 'Restored the previous suggestion.', undefined, undefined, undefined, undefined, receipt);
      db.prepare(`UPDATE authoring_conversations SET version=?,run_id=?,updated_at=?,state=?,view=?
        WHERE id=? AND owner_id=?`).run(nextVersion, runId, Date.now(), json(nextState), json(nextView), row.id, actor);
      return receipt;
    });
    return { ...read(actor, key, lease, discussionId), undoReceipt };
  }
  function suggestionContext(actor, key, input, lease, signal, discussionId, decision = false) {
    access(actor, key, lease);
    if (!input || Object.keys(input).length !== (decision ? 5 : 3) || !token(input.runId)
        || !version(input.expectedVersion) || !digestToken(input.offerDigest)
        || decision && (!token(input.operationId) || !token(input.token))) throw conflict();
    const locator = { runId: input.runId, expectedVersion: input.expectedVersion, offerDigest: input.offerDigest };
    const row = selectedRow(actor, key, discussionId);
    if (!row) throw conflict();
    return { actor, key, lease, signal, input: decision ? { ...locator, token: input.token, operationId: input.operationId } : locator,
      current: () => rowFor(actor, key, row.id), append };
  }

  async function turn(actor, projectId, input, lease, { discussionId } = {}) {
    access(actor, projectId, lease);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'Send a short request with its saved version.');
    const { explainOnly, edit, shown, ...request } = input;
    const shownTarget = Object.hasOwn(input, 'shown') ? shownEdit(shown) : undefined;
    if (shownTarget && (!shared || Object.hasOwn(input, 'edit') || Object.hasOwn(input, 'explainOnly')))
      throw new AppError(400, 'Send with one exact edit target.');
    const notesOption = Object.hasOwn(request, 'includeTaskNotes');
    if (Object.keys(request).length !== (notesOption ? 5 : 4)
        || notesOption && (!shared || !projectId.startsWith('PERSONAL:') || typeof input.includeTaskNotes !== 'boolean')
        || !token(input.operationId) || !version(input.expectedVersion)
        || !version(input.expectedDraftVersion) || typeof input.text !== 'string' || !input.text.trim() || !input.text.isWellFormed()
        || Buffer.byteLength(input.text) > 8192) throw new AppError(400, 'Send a short request with its saved version.');
    let options;
    try { options = normalizeSendOptions({ explainOnly, edit: shownTarget ? {
      kind: shownTarget.kind, id: shownTarget.id,
      ...(shownTarget.kind !== 'proposal' && shownTarget.offerDigest && { replaceOfferId: shownTarget.offerDigest }),
    } : edit }); }
    catch { throw new AppError(400, 'Choose an exact version to edit or ask for an explanation.'); }
    const prior = selectedRow(actor, projectId, discussionId), hash = digest(json({ ...request, ...(shownTarget ? { shown: shownTarget } : options) }));
    if (discussionId === undefined && shared?.allowsDiscussions(actor, projectId) && db.prepare(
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
    const pendingOfferId = pending ? digest(json(pending.proposal)) : undefined;
    try { checkEditOffer(options.edit, pendingOfferId); }
    catch { throw conflict(); }
    const id = prior?.id ?? randomUUID(), runId = randomUUID(), controller = new AbortController();
    const readIsolation = () => { authorize(); return json(adapter.isolation?.(hostScope) ?? null); };
    const isolation = readIsolation(), isolationDeclarations = JSON.parse(isolation);
    const packet = authoring.compiler && canPrepareWith(adapter) && isolation !== 'null'
      ? preparationPacket : undefined;
    const readEditSource = () => {
      if (!options.edit) return;
      const { kind, id } = options.edit;
      const source = kind === 'proposal' ? pending.proposal.source : shared.editVersion(actor, projectId, lease, options.edit);
      if (!source?.programs || !Array.isArray(source.cases)) throw conflict();
       const { programs, agreement, cases, view, params, retainedTaskView } = source;
       return { kind, id, programs, agreement, cases, view: view ?? null, params: params ?? null,
         ...(retainedTaskView === true && { retainedTaskView }) };
    };
    if (options.edit && !packet) throw conflict();
    const editSource = readEditSource();
    const editCurrent = () => {
      try { return !editSource || json(readEditSource()) === json(editSource); }
      catch { return false; }
    };
    // A fresh Team discussion does not inherit an inactive draft, however many messages it takes.
    // Once it saves a draft of its own, it revises that draft. The draft and selection versions are still checked every time.
    const freshStart = prior ? JSON.parse(prior.state).freshStart === true : !!packet && shared.startsFresh(actor, projectId, authorize, fresh);
    const readBase = () => baseFor(actor, projectId, authorize, prior, !!packet, freshStart && editSource?.kind !== 'draft');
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
      if (previousState?.suggestions) {
        const offer = latestOffer?.offer;
        if (!offer || previousWithdrawal || offerReceipt(prior, latestOffer)?.revisionId
            || offer.hostId !== adapter.id || !canExport(offer.source, entries)) return null;
         const { agreement, programs, cases, view } = offer.source;
         return { agreement, programs, cases, ...(view && { view }) };
      }
      const saved = new Set();
      for (const { payload } of transcriptRows()) {
        const { id, offer, receipt } = JSON.parse(payload);
        if (receipt?.revisionId && receipt.offerDigest) saved.add(receipt.offerDigest);
        if (!offer) continue;
        if (id === previousWithdrawal || offer.kind !== PREPARED_MINI_APP || offer.hostId !== adapter.id || saved.has(digest(json(offer)))
            || !canExport(offer.source, entries)) return null;
         const { agreement, programs, cases, view, params } = offer.source;
          return providerReviewSource({ agreement, programs, cases, ...(view && { view, params: params ?? null }) });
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
         const projectReferences = adapter.projectReferences?.(hostScope, input.text);
        if (describedAtDiscovery && meaningOf(describedAtDiscovery) !== meaningOf(described)) throw new AuthoringError('STALE_CONTEXT');
        describedAtDiscovery = described || undefined;
           // An exactly selected retained view is an input for a checked successor, not a declaration in today's catalog.
           if (editSource && !editSource.retainedTaskView
               && (!canExport(editSource, described.entries) || packet.undescribedUse(editSource.programs, described.entries)))
            throw new AuthoringError('STALE_CONTEXT');
          const saved = !editSource && packet && !base.fresh && adapter.readPrior?.(hostScope);
        // The examples of an older draft can lack facts that are observed now. Its rules are still the base to revise.
         const prior = !saved || saved.unavailable === true ? null : saved.retainedTaskView ? saved : [saved, { ...saved, cases: [], casesUnavailable: true }]
          .find(item => canExport(item, declarations.entries)) ?? null, priorUnavailable = !!saved && !prior;
          savedExamples = editSource?.kind === 'proposal' ? [] : editSource?.cases ?? prior?.cases ?? [];
          const status = packet ? shared.authoringContext(actor, projectId, lease, base) : {};
           const { taskView } = status;
           const excluded = taskView && editSource?.params?.excludedProjects;
           const editSettings = excluded && reviewProjectPresentation(db, actor, {
             programs: [], cases: [], params: editSource.params,
           }).labels;
          const providerCatalog = taskView ? { ...described, semantics: taskViewDisplaySemantics(described.semantics) } : described;
          let liveRules;
         const liveSource = status.liveSource;
         if (liveSource && (!liveSource.isolationDigest || liveSource.isolationDigest === digest(isolation))
             && canExport(liveSource, described.entries)
             && !packet.undescribedUse(liveSource.programs, described.entries)) {
           // Only the human-facing review substitutes teammate display names.
             liveRules = packet.reviewPrograms(liveSource.programs, described.entries, providerCatalog.semantics, undefined, liveSource.view).rules;
          }
          const facts = { ...(providerCatalog ? describedCatalog(declarations, providerCatalog) : declarations),
             ...(taskView && { taskView: { ...taskView, ...(editSettings && {
               editing: { kind: editSource.kind, excludedProjects: excluded.map(id => editSettings[id]) },
             }) } }),
           ...(projectReferences && { projectReferences }),
          ...(isolationDeclarations && { isolation: { ...isolationDeclarations, ...(caseFacts && { facts: caseFacts }) } }),
            ...(packet ? { base: baseRef, ...(editSource ? { editSource: providerReviewSource(editSource) } : { prior: providerReviewSource(prior) }),
               selection: status.selection, draft: status.draft, ...(priorUnavailable && { priorUnavailable }),
              ...(status.liveDiffers && !liveRules && { liveRulesOmitted: true }) }
            : { preparation: 'UNAVAILABLE' }), ...(options.explainOnly && { explainOnly: true }) };
         const unsavedProposal = packet && !priorUnavailable && editSource?.kind !== 'proposal' && readUnsaved(declarations.entries);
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
     const baseRef = packet && digest(json({ id, runId, base, actor, projectId, sessionId: lease.sessionId, ...(editSource && { edit: options.edit, source: digest(json(editSource)) }) }));
    // Keep the latest HTTP or transport failure in private state without a schema change.
     const previousState = prior && JSON.parse(prior.state);
     const oldPointer = pending && { messageId: pendingMessageId, digest: pendingOfferId, edit: previousState?.edit };
     const initialSuggestions = previousState?.suggestions ?? (shownTarget && oldPointer ? { current: oldPointer } : undefined);
       const encoded = ({ offerDiagnostic, carriedBase, retainedEdit = options.edit, providerFailure = previousState?.providerFailure, preparationRejections,
        suggestions = initialSuggestions,
       lastPreparationRejection = previousState?.lastPreparationRejection,
       withdrawnOffer = previousWithdrawal ?? null } = {}) => JSON.stringify({
       definitionId, targetKey: projectId, base: carriedBase ?? base, ...(freshStart && { freshStart }),
        sessionId: lease.sessionId, baseDraft: start, handles: state.handles, offerDiagnostic, providerFailure,
          preparationRejections, lastPreparationRejection, withdrawnOffer, edit: retainedEdit, suggestions });
    const row = { id, owner_id: actor };
    const transcriptRows = () => prior ? db.prepare(`SELECT payload FROM authoring_messages
      WHERE conversation_id=? AND owner_id=? ORDER BY sequence DESC`).iterate(prior.id, actor) : [];
     const transcript = facts => {
       if (facts.priorUnavailable) return { messages: [], truncated: true };
       const history = authoringTranscript(transcriptRows(), offer => packet && offer.kind === PREPARED_MINI_APP
         && !(previousWithdrawal && isDeepStrictEqual(offer, latestOffer.offer))
         && offer.hostId === adapter.id && canExport(offer.source, JSON.parse(catalogAtDiscovery).entries));
       if (!facts.taskView || facts.taskView.name.toLowerCase() === 'weekly review') return history;
       // Earlier inspection replies could copy the old hook label as the view's name.
       // Correct that phrasing only after the transcript's offer export checks.
       return { ...history, messages: history.messages.map(message => message.role === 'assistant'
         ? { ...message, text: message.text.replace(/^It would create a Weekly review section\b/i, 'This view would get a section') }
         : message) };
     };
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
     let claimedChange, claimedParams;
     const changeCurrent = () => !claimedChange || isDeepStrictEqual(claimedParams,
       shownChange(claimedChange, editSource, input.text, quote => adapter.projectReferences?.(hostScope, quote)))
       && (!claimedParams || !unavailableReviewProject(db, actor, [], [], claimedParams));
     const catalogCurrent = () => {
       if (!editCurrent()) return false;
       if (catalogAtDiscovery === undefined) return true;
      try {
         return changeCurrent() && readCatalog() === catalogAtDiscovery && readIsolation() === isolation
          && (!describedAtDiscovery || meaningOf(describe(JSON.parse(catalogAtDiscovery).entries)) === meaningOf(describedAtDiscovery));
      }
      catch { return false; }
    };
     let handler, checkedProposal, frozenChange, linkedTaskSaveUnverified;
    const prepareTool = packet && {
      invalidOfferCode: 'SHARED_OFFER_INVALID', retainOfferDiagnostic: true,
       async run(host, args, controls) {
         if (!catalogAtDiscovery) throw new AuthoringError('STALE_CONTEXT');
         let params = editSource?.params ?? undefined;
         if (shownTarget) {
           const { change, ...candidate } = args;
           params = shownChange(change, editSource, input.text, quote => adapter.projectReferences?.(hostScope, quote));
           const settings = candidate.candidate?.programs?.map(program => program.params ?? null);
           if (!Array.isArray(settings)) throw new AuthoringError('INVALID_TOOL_ARGUMENTS');
           const identity = json({ change, params, settings });
           if (frozenChange !== undefined && frozenChange !== identity) throw new AuthoringError('INVALID_TOOL_ARGUMENTS');
           if (editSource.params && !change.changeDefaults) {
             const defaults = editSource.programs.map(program => JSON.parse(program.source).params ?? null);
             if (!isDeepStrictEqual(defaults, settings.map(value => {
               try { return value === null ? null : { type: value.type, defaults: JSON.parse(value.defaults) }; }
               catch { return null; }
             }))) throw new AuthoringError('INVALID_TOOL_ARGUMENTS');
           }
           frozenChange = identity;
           claimedChange = change;
           claimedParams = params;
           args = candidate;
         }
          handler ??= preparationHandler({ packet, adapter, hostScope, catalog: catalogAtDiscovery, described: describedAtDiscovery,
             isolation: isolationDeclarations, base, baseRef, saved: () => savedExamples, editSource, params, exampleClock: authoring.exampleClock,
           check() {
             if (!current() || !catalogCurrent() || json(base) !== json(scoped.base())) throw new AuthoringError('STALE_CONTEXT');
           },
           checkExample() { if (!current()) throw new AuthoringError('STALE_CONTEXT'); },
         });
           let result;
           try {
             result = await handler.run(host, args, controls);
           } catch (error) {
             const issue = error.diagnostics?.[0];
             const at = issue?.code === 'LINK_UNAVAILABLE' && /^\/agreement\/dependencies\/(\d+)\/links\/(\d+)$/.exec(issue.path);
             if (at && adapter.tasks && projectId.startsWith('TEAM:')) {
               const dependencies = args.candidate?.agreement?.dependencies;
               const link = dependencies?.[at[1]]?.links?.[at[2]];
               const relationships = describedAtDiscovery?.semantics?.relationships;
               const relation = relationships?.[link?.relationship];
               linkedTaskSaveUnverified ||= relation?.from === 'tasks.create' && relation.to === 'TaskBeforeCreate'
                 && link.from?.hook === 'TaskCreated' && link.to?.hook === 'TaskBeforeCreate'
                 && dependencies.some(({ links }) => links.some(({ relationship, to }) =>
                   relationships[relationship]?.to === 'tasks.linkedTask.status' && to.hook === 'TaskBeforeComplete'));
             }
             throw error;
           }
            if (shownTarget && result.event?.terminal?.proposal) {
              const proposal = result.event?.terminal?.proposal, source = proposal?.source;
              if (!source || source.review.gaps.length
                  || !(editSource.retainedTaskView && params === undefined) && !isDeepStrictEqual(source.params, params)
                 || !editSource.cases.every(({ id, initial, actions }) => source.cases.some(item =>
                   item.id === id && isDeepStrictEqual([item.initial, item.actions], [initial, actions]))))
               throw new AuthoringError('INVALID_TOOL_ARGUMENTS');
              const sameBehavior = isDeepStrictEqual([source.programs, source.view ?? null, source.params ?? null],
                [editSource.programs, editSource.view, editSource.params]);
              if (sameBehavior && !(editSource.kind === 'proposal'
                  && pending.proposal.source.review.gaps?.some(gap => gap.checked)
                  && isDeepStrictEqual(source.agreement, editSource.agreement)
                  && source.cases.length > editSource.cases.length
                  && isDeepStrictEqual(source.cases.slice(0, editSource.cases.length), editSource.cases)))
                throw new AuthoringError('INVALID_TOOL_ARGUMENTS');
             checkedProposal = proposal;
          }
          return result;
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
             const privateState = JSON.parse(currentRow().state);
             const preparationRejections = privateState.preparationRejections;
             if (cp.branchHintIncluded !== undefined) {
               const rejected = preparationRejections?.find(({ ordinal }) => ordinal === cp.branchHintIncluded);
               if (rejected?.branchHintOffered) rejected.branchHintIncluded = true;
             }
             const rejections = cp.preparationRejection
               ? [...(preparationRejections ?? []), { ordinal: cp.ordinal, ...cp.preparationRejection }].slice(0, 2)
               : preparationRejections;
             db.prepare('UPDATE authoring_conversations SET state=? WHERE id=? AND run_id=?')
                 .run(encoded({ providerFailure: providerFailure ?? privateState.providerFailure, preparationRejections: rejections }), id, runId);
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
         const candidateTool = packet?.prepareCandidateTool(isolationDeclarations, publishedEntries(), { snapshot: publishedSnapshot(), base: baseRef });
         const result = await runAuthoringTurn({ provider: { ...native, complete: value => track(() => {
           if (!catalogCurrent()) throw new AuthoringError('STALE_CONTEXT');
           return native.complete(value);
         }) },
           host: scoped, tools: [clarificationTool, ...(candidateTool ? [shownTarget ? shownTool(candidateTool) : candidateTool] : [])],
           maxProviderCalls: 2, maxRepairs: 1, requireDiagnosedRepair: true,
           hostTools: packet ? { prepare_candidate: prepareTool } : {}, context, state,
              instructions: `${instructions}\n\nIn replies to the person, name the task, project, rule or view and describe what happens in everyday terms. For a limit, say what Daymark can or cannot do. Keep tool labels and terms such as declared or resolved settings out of the reply. Treat fixed host behavior as a fact, not a choice. When the request and host facts settle the behavior, prepare the rule and state any material interpretation or limit in the agreement. Ask only if an unresolved business choice changes the result. Explain unsupported requirements; never silently weaken them.${adapter.tasks && projectId.startsWith('TEAM:') && packet?.reviewDependencies
                ? '\n\nFor each outcome, name only the events needed for that outcome. Events running in sequence do not by themselves make the outcome depend on a relationship. Keep dependencies the outcome requires, and show each one in an ordered example.' : ''}${shownTarget
              ? `\n\nAnswer questions directly. If the requested change is ambiguous, ask one question; do not prepare a replacement. Only for an explicit change to the displayed version, call prepare_candidate with change.kind and change.id matching editSource, an exact quote from the current request, and a separate description of the requested change. Keep existing example inputs and all unrelated expectations. For explicit resolved exclusion changes, use only project IDs named in that quote, in includeProjects (remove from exclusions) or excludeProjects (add to exclusions). Otherwise send empty lists. Set changeDefaults only when the user explicitly requests changing the declared defaults. Do not guess an expected example result from a run.${editSource?.view ? ' Compare a Task view with the version in use using taskView.inUse, including its resolved project exclusions. The displayed edit source and the in-use version can differ. If settings are unavailable, say so instead of inferring them from the rule or draft.' : ''}` : ''}`,
             discoverBeforeReply: true, transcript, pendingOfferId,
            input: { id: input.operationId, expectedVersion: input.expectedVersion, text: input.text, ...options }, signal: controller.signal });
        await Promise.allSettled([...ctx.tracked]);
        if (!ctx.admitted) throw new AppError(409, safeMessage(codeFor(result.code)));
        transaction(db, () => {
          const saved = currentRow();
          if (!ownsRun(saved)) return;
          const cancelled = saved.cancel_requested === 1 || controller.signal.aborted;
           const accepted = !cancelled && current() && catalogCurrent() && draftMatches(state.handles, scoped.readDraft())
             && json(base) === json(scoped.base());
            const provisional = shownTarget && result.proposal && (!checkedProposal || !isDeepStrictEqual(checkedProposal, result.proposal));
            const code = cancelled ? 'CANCELLED' : !accepted ? 'STALE_CONTEXT' : provisional ? 'SHARED_OFFER_INVALID' : result.code ? codeFor(result.code) : null;
            const newProposal = accepted && packet && !provisional ? result.proposal : undefined;
             const withdrawnOffer = newProposal ? null : previousWithdrawal ?? null;
             let carried = false;
             if (pending && packet && !newProposal && (accepted || cancelled || shownTarget)) {
              try { carried = shared.offerReady(actor, projectId, lease, prior); }
              catch { /* Losing the session stops carry, but must not stop finalization. */ }
            }
           const proposal = newProposal || (carried ? pending.proposal : undefined);
           const offerMessageId = carried ? pendingMessageId : undefined;
            const status = carried ? 'AWAITING_USER' : cancelled ? 'CANCELLED' : accepted && !provisional ? result.status : 'BLOCKED';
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
               const rejection = accepted ? result.rejection : undefined;
               const failure = (code === 'SHARED_OFFER_INVALID' || code === 'INVALID_TOOL_ARGUMENTS' && rejection)
                 && shared?.preparationFailure(actor, projectId, diagnostic?.code ?? rejection?.preparationCode,
                   !!base.selectionRevisionId, linkedTaskSaveUnverified);
              const text = failure || (rejection ? result.message : code ? safeMessage(code) : accepted ? result.message?.slice(0, 8192) : null);
               append(row, `${runId}-assistant`, 'assistant', text, undefined, newProposal,
                 rejection?.requestId ?? (failure ? input.operationId : undefined), rejection, undefined, undefined,
                 accepted ? result.correctionExplanation : undefined);
             const { providerFailure, preparationRejections } = JSON.parse(saved.state);
             const suggestions = newProposal && (shownTarget || initialSuggestions) ? {
               current: { messageId: `${runId}-assistant`, digest: digest(json(newProposal)), edit: options.edit },
               ...(shownTarget && oldPointer && { previous: initialSuggestions?.current ?? oldPointer }),
             } : initialSuggestions;
            const lastPreparationRejection = (failure || rejection) && preparationRejections?.length
              ? { runId, version: saved.version, userMessageId: input.operationId, rejections: preparationRejections }
              : previousState?.lastPreparationRejection;
          db.prepare(`UPDATE authoring_dispatches SET outcome='UNKNOWN' WHERE conversation_id=? AND owner_id=? AND run_id=? AND outcome IS NULL`).run(id, actor, runId);
           db.prepare('UPDATE authoring_conversations SET status=?,cancel_requested=?,updated_at=?,state=?,view=? WHERE id=? AND run_id=?')
                .run(status, carried ? 0 : saved.cancel_requested, Date.now(), encoded({ offerDiagnostic, withdrawnOffer, carriedBase: carried ? proposal.base : undefined,
                   retainedEdit: !newProposal && (carried || suggestions) ? suggestions?.current?.edit ?? previousState?.edit ?? null : options.edit,
                   providerFailure, preparationRejections, lastPreparationRejection, suggestions }),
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
    ...(shared && { chooseDiscussion, prepareAgain, undoSuggestion,
      suggestionPreview(actor, key, input, lease, signal, discussionId) {
        return shared.suggestionPreview(suggestionContext(actor, key, input, lease, signal, discussionId));
      },
      async applySuggestion(actor, key, input, lease, signal, discussionId, apply) {
        const context = suggestionContext(actor, key, input, lease, signal, discussionId, true);
        const suggestionDecision = await shared.applySuggestion(context, apply);
         return { ...readRow(actor, key, lease, context.current()),
           ...(suggestionDecision.status === 'CLOSED' ? { closedDecision: suggestionDecision } : { suggestionDecision }) };
      },
       suggestionReceipt(actor, key, operationId, lease, discussionId, settle = false) {
         access(actor, key, lease);
         if (!token(operationId)) throw conflict();
         let row;
         if (discussionId !== undefined) row = selectedRow(actor, key, discussionId);
         else {
           const existing = db.prepare('SELECT conversation_id FROM authoring_operations WHERE owner_id=? AND operation_id=? LIMIT 2')
             .all(actor, operationId);
           if (existing.length > 1) throw conflict();
           if (existing.length) {
             row = rowFor(actor, key, existing[0].conversation_id);
             if (!row) throw conflict();
           } else if (settle) {
             if (db.prepare(`SELECT 1 FROM authoring_conversations WHERE ${scope} LIMIT 1 OFFSET 1`)
               .get(actor, definitionId, key)) throw conflict();
             row = rowFor(actor, key);
           }
         }
         if (!row) throw new AppError(404, 'That action receipt is unavailable.');
         const context = { actor, key, lease, current: () => rowFor(actor, key, row.id) };
         const suggestionDecision = settle ? shared.settleSuggestionDecision(context, operationId)
           : shared.suggestionReceipt(context, operationId);
         if (!suggestionDecision) throw new AppError(404, 'That action receipt is unavailable.');
         return { ...readRow(actor, key, lease, context.current()),
           ...(suggestionDecision.status === 'CLOSED' ? { closedDecision: suggestionDecision } : { suggestionDecision }) };
      },
      forgetDiscussion: sessionId => currentDiscussions.delete(sessionId),
      older(actor, key, before, lease, discussionId) {
      access(actor, key, lease);
      const row = selectedRow(actor, key, discussionId);
      if (!row) throw conflict();
      return page(row, actor, key, before);
    }, discussions(actor, key, lease, before) {
      access(actor, key, lease);
       requireDiscussions(actor, key);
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
    }, recoverDiscussion(actor, key, lease, operationId, close = false) {
      const receipt = { firstSubmission: { operationId, status: 'CLOSED' } };
      const resolve = () => {
        access(actor, key, lease);
        requireDiscussions(actor, key);
        if (!token(operationId)) throw new AppError(400, 'Use the original discussion operation.');
        const saved = db.prepare(`SELECT c.id,c.state,o.run_id,o.admitted_version,o.body_hash
          FROM authoring_conversations c LEFT JOIN authoring_operations o
          ON o.conversation_id=c.id AND o.owner_id=c.owner_id AND o.operation_id=c.creation_operation_id
          WHERE c.owner_id=? AND c.creation_operation_id=?`).get(actor, operationId);
        if (saved) {
          if (saved.admitted_version !== 1) throw unavailableDiscussion(key);
          if (saved.body_hash === closedFirstTurn) {
            const { definitionId, closedTargetKey } = JSON.parse(saved.state);
            if (definitionId !== closedFirstTurn || closedTargetKey !== key) throw unavailableDiscussion(key);
            return receipt;
          }
          return { ...read(actor, key, lease, saved.id), operation: {
            id: operationId, discussionId: saved.id, runId: saved.run_id, version: saved.admitted_version,
          } };
        }
        if (!close || db.prepare('SELECT 1 FROM authoring_operations WHERE owner_id=? AND operation_id=? LIMIT 1').get(actor, operationId))
          throw unavailableDiscussion(key);
        // Reserve the same creation ID as Send without adding a discussion to either history.
        const id = randomUUID(), runId = randomUUID(), now = Date.now();
        db.prepare(`INSERT INTO authoring_conversations
          (id,owner_id,creation_operation_id,version,run_id,status,cancel_requested,updated_at,state,operations,view,created_at)
          VALUES (?,?,?,1,?,'INTERRUPTED',0,?,?,'[]','{}',?)`).run(id, actor, operationId, runId, now,
          json({ definitionId: closedFirstTurn, closedTargetKey: key }), now);
        db.prepare('INSERT INTO authoring_operations VALUES (?,?,?,?,?,1)').run(id, actor, operationId, closedFirstTurn, runId);
        return receipt;
      };
      return close ? transaction(db, resolve) : resolve();
    }, recoverConfirmation(actor, key, lease, input) {
      access(actor, key, lease);
      const unavailable = () => key.startsWith('PERSONAL:')
         ? new AppError(404, 'That saved confirmation is unavailable.') : unavailableDiscussion(key);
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
