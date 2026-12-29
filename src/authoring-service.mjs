import { AppError, transaction } from './data.mjs';
import { TASK_DEFINITION, digest, json } from './extension-catalog.mjs';
import { estimateAuthoringMicros, readAuthoringConfig, LEGACY_OPENAI_RESERVE_MICROS, REPRICED_OPENAI_RESERVE_MICROS } from './authoring-config.mjs';
import { AuthoringError, createAuthoringProvider, PROVIDER_REPLY_CODES } from './authoring-provider.mjs';
import { createScopedAuthoringTurns, createTeamAuthoringTurns } from './team-authoring-turns.mjs';
import { NO_PROPOSAL_MESSAGE, sharedCompletionAuthoring } from './shared-completion-authoring.mjs';
import { projectAccess } from './team-native.mjs';

export const AUTHORING_CODES = Object.freeze(['AI_NOT_CONFIGURED', 'AI_CONFIG_INVALID', 'AI_CREDENTIALS_MISSING', 'HOST_UNAVAILABLE', 'LEGACY_CUSTOMIZATION_RETIRED',
  'AUTHORING_GUIDE_UNAVAILABLE',
  'SPEND_LIMIT', 'BUDGET_EXHAUSTED', 'CONVERSATION_LIMIT', 'CONFIG_CHANGED', 'BYTE_LIMIT', 'CONTEXT_LIMIT', 'TOKEN_LIMIT', 'TIME_LIMIT', 'EXPIRED',
  'RUN_INTERRUPTED', 'CANCELLED', 'STALE_CONTEXT', 'STALE_DRAFT', 'STALE_CONVERSATION', 'AI_BUSY', 'PROVIDER_TIMEOUT',
  'PROVIDER_UNAVAILABLE', 'CREDENTIALS_INVALID', 'PROVIDER_RATE_LIMIT', 'PROVIDER_REDIRECT', ...PROVIDER_REPLY_CODES,
  'HOST_RESULT_INVALID', 'INVALID_TOOL_ARGUMENTS', 'TEAM_OFFER_INVALID', 'PERSONAL_OFFER_INVALID', 'SHARED_OFFER_INVALID', 'REVIEW_NOT_READY', 'CHECKPOINT_UNCERTAIN', 'TOOL_FAILED', 'AI_CONFIG_SAVE_FAILED']);
const codeFor = value => value === 'DISPATCH_DENIED' ? 'SPEND_LIMIT' : AUTHORING_CODES.includes(value) ? value : 'TOOL_FAILED';
const safeMessage = code => code === 'PROVIDER_REPLY_BODY_INTERRUPTED'
  ? 'Daymark couldn’t read the assistant’s full reply. Your saved work is still here. Check it before sending another message.'
  : PROVIDER_REPLY_CODES.includes(code)
  ? 'Daymark couldn’t use the assistant’s answer. Your saved work is still here. Check it before sending another message.'
  : ({
  AI_NOT_CONFIGURED: 'AI authoring is not configured. Configure the assistant to create a customization. Native tasks remain available.',
  LEGACY_CUSTOMIZATION_RETIRED: 'This earlier customization is read-only. Its saved discussion and results are kept. Start a new customization to change task behavior.',
  AI_CONFIG_INVALID: 'The operator AI configuration needs attention.', AI_CREDENTIALS_MISSING: 'The operator AI credentials are unavailable.',
  AUTHORING_GUIDE_UNAVAILABLE: 'The assistant guide is unavailable. Native tasks and saved review remain available.',
  SPEND_LIMIT: 'The assistant’s spending limit doesn’t cover this. Your work is saved, and you can keep using Tasks. Before you send another request, review the limit and the costs so far in Assistant settings.', AI_BUSY: 'Another authoring request is still settling. Check its saved state.',
  PROVIDER_RATE_LIMIT: 'The AI service refused this request because of a request or account limit. Any saved proposal and examples are kept. Check the provider usage and limits before retrying manually.',
  STALE_DRAFT: 'The draft changed. Read saved state before continuing.', STALE_CONVERSATION: 'The conversation changed. Read saved state before continuing.',
  RUN_INTERRUPTED: 'The previous run was interrupted. Check the current draft before explicitly continuing.',
  CANCELLED: 'You stopped this request. It saved no draft and changed no rule. The AI service may still charge for work it had started.',
  CONTEXT_LIMIT: 'This request could not fit safely within the authoring limits. Saved work is kept. You can inspect its checks or send a smaller request.',
  CONVERSATION_LIMIT: 'The owner conversation limit has been reached.', CONFIG_CHANGED: 'The AI configuration changed. Check saved state before sending again.',
  BUDGET_EXHAUSTED: 'This authoring run reached its resource limit.', REVIEW_NOT_READY: 'Run the current independent examples before offering review.',
  INVALID_TOOL_ARGUMENTS: 'The assistant could not finish preparing the example checks. Saved work is kept. Continue explicitly to try again.',
  TEAM_OFFER_INVALID: 'Daymark couldn’t prepare a proposal. No draft was saved. You can send a new message with the change you want, including any details you’ve already agreed to.',
   SHARED_OFFER_INVALID: NO_PROPOSAL_MESSAGE,
  PERSONAL_OFFER_INVALID: 'Daymark could not compile the proposed rule or validate its examples. No draft was saved. Ask the assistant to correct the proposal, then review it before confirming again.',
}[code] ?? 'Authoring could not finish safely. Check saved state before continuing.');
const error = (status, code) => { const value = new AppError(status, safeMessage(code)); value.code = codeFor(code); return value; };
const stop = code => { throw new AuthoringError(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = value => JSON.stringify(value);
const length = value => Buffer.byteLength(encode(value));
const draftHandles = value => ({ revisionId: value.revisionId, draftVersion: value.draftVersion, suiteDigest: value.suiteDigest });
const same = (a, b) => a?.revisionId === b?.revisionId && a?.draftVersion === b?.draftVersion && a?.suiteDigest === b?.suiteDigest;
const operation = (id, runId, version) => ({ id, runId, version });
const readableDefinition = id => id === TASK_DEFINITION || id === 'daymark.task-completed/3';

// One app/data owner. The database journals work; the map contains only live cancellation/settlement handles.
export function createAuthoringService({ db, lifecycle, teamCapability, config = readAuthoringConfig(), fetchImpl,
  checkpointFault = () => {}, sharedCompletionCompiler, preparationPacket, preparationFor = () => preparationPacket, preparationAdapter, exampleClock }) {
  // New work uses only the pinned Core packet. Without it, saved work stays readable and Send is unavailable.
  const ready = !!preparationPacket && typeof preparationAdapter?.discover === 'function';
  const authoring = { instructions: ready ? preparationPacket.instructions : null, preparationPacket, preparationFor,
    compiler: sharedCompletionCompiler, adapter: preparationAdapter, exampleClock };
  const live = new Map(); let closing = false;
  const rowFor = (owner, id) => db.prepare('SELECT * FROM authoring_conversations WHERE id=? AND owner_id=?').get(id, owner);
  const linkFor = (owner, id) => db.prepare('SELECT * FROM extension_conversation_links WHERE owner_id=? AND conversation_id=?').get(owner, id);
  const selectionGeneration = (owner, current, hookId) => current.extension?.hookId === hookId
    ? current.selection.generation : lifecycle.collection(owner).selections[hookId].generation;
  const held = () => {
    const value = db.prepare('SELECT reserved_micros FROM authoring_budget WHERE id=1').get()?.reserved_micros;
    if (!integer(value)) stop('CHECKPOINT_UNCERTAIN'); return value;
  };
  const allowance = () => {
    const raw = held();
    const cleared = db.prepare('SELECT cleared_estimated_micros FROM authoring_budget WHERE id=1').get()?.cleared_estimated_micros;
    const { tracked, legacy, estimated } = db.prepare(`SELECT COALESCE(SUM(coalesce(estimated_micros,reserved_micros)),0) AS tracked,
      COALESCE(SUM(estimated_micros),0) AS estimated,
      COALESCE(SUM(CASE WHEN estimated_micros IS NULL AND reserved_micros=? THEN 1 ELSE 0 END),0) AS legacy
      FROM authoring_dispatches WHERE kind='provider' AND outcome IS NOT 'REJECTED'`).get(LEGACY_OPENAI_RESERVE_MICROS);
    if (!integer(tracked) || !integer(cleared) || tracked > raw - cleared || !integer(legacy)) stop('CHECKPOINT_UNCERTAIN');
    const old = BigInt(LEGACY_OPENAI_RESERVE_MICROS), delta = BigInt(REPRICED_OPENAI_RESERVE_MICROS - LEGACY_OPENAI_RESERVE_MICROS);
    // Reset keeps spend and holds but removes dispatch history. Treat unaccounted holds as
    // legacy OpenAI at worst, without rewriting immutable receipts or refunding credit.
    const untracked = BigInt(raw - tracked - cleared);
    const total = BigInt(raw) + BigInt(legacy) * delta + (untracked * delta + old - 1n) / old;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) stop('CHECKPOINT_UNCERTAIN');
    return { estimatedMicros: estimated + cleared, heldMicros: Number(total) - estimated - cleared };
  };
  const effectiveHeld = () => { const { estimatedMicros, heldMicros } = allowance(); return estimatedMicros + heldMicros; };
  // Called inside the live checkpoint transaction. Only the first definitive result can settle.
  function recordDispatchResult(id, owner, run, cp, estimatedMicros) {
    const item = db.prepare('SELECT kind,reserved_micros,outcome FROM authoring_dispatches WHERE conversation_id=? AND owner_id=? AND run_id=? AND ordinal=?')
      .get(id, owner, run, cp.ordinal);
    if (!item || item.outcome !== null || item.kind !== cp.kind || !['SUCCESS', 'REJECTED', 'UNKNOWN'].includes(cp.outcome)) stop('HOST_RESULT_INVALID');
    const busy = cp.kind === 'provider' && cp.outcome === 'REJECTED' && cp.providerFailure?.kind === 'LOCAL_BUSY';
    if (cp.kind === 'provider' && cp.outcome === 'REJECTED' && !busy) stop('HOST_RESULT_INVALID');
    const estimate = cp.kind === 'provider' && cp.outcome === 'SUCCESS' && integer(estimatedMicros) && estimatedMicros <= item.reserved_micros
      ? estimatedMicros : null;
    if (busy || estimate !== null) {
      const next = held() - (item.reserved_micros - (estimate ?? 0));
      if (!integer(next)) stop('CHECKPOINT_UNCERTAIN');
      db.prepare('UPDATE authoring_budget SET reserved_micros=? WHERE id=1').run(next);
    }
    // A provider REJECTED row proves there was no request. Keep the original reservation in the receipt.
    if (db.prepare(`UPDATE authoring_dispatches SET outcome=?,estimated_micros=?
      WHERE conversation_id=? AND owner_id=? AND run_id=? AND ordinal=? AND outcome IS NULL`)
      .run(cp.outcome, estimate, id, owner, run, cp.ordinal).changes !== 1) stop('CHECKPOINT_UNCERTAIN');
  }
  const decode = row => {
    try { return { state: JSON.parse(row.state), operations: JSON.parse(row.operations), view: JSON.parse(row.view) }; }
    catch { throw error(503, 'HOST_RESULT_INVALID'); }
  };
  function availability() {
    let code = closing ? 'HOST_UNAVAILABLE' : config.status !== 'ready' ? config.code : null;
    if (code === null && !authoring.instructions) code = 'AUTHORING_GUIDE_UNAVAILABLE';
    return { available: code === null, code, provider: config.status === 'ready' ? config.provider : null,
      model: config.status === 'ready' ? config.model : null };
  }

  // Recovery is readback only. No provider, compiler or simulation is called at startup.
  transaction(db, () => {
    for (const row of db.prepare("SELECT * FROM authoring_conversations WHERE status IN ('RUNNING','CANCELLING')").all()) {
      const value = decode(row);
      if (value.state.definitionId !== TASK_DEFINITION || !linkFor(row.owner_id, row.id)) continue;
      value.state.status = 'BLOCKED'; value.state.lastResult = { status: 'BLOCKED', code: 'RUN_INTERRUPTED' };
      value.state.continuation = undefined; value.state.pending = undefined; value.state.evidenceHandle = null;
      value.view.code = 'RUN_INTERRUPTED'; delete value.view.proposal;
      if (value.view.confirmation !== 'saved') value.view.review = null;
      if (value.view.confirmation === 'preparing') {
        value.view.confirmation = 'unsaved';
        appendMessage(row.owner_id, row.id, { id: `${row.run_id}-confirm`, role: 'host', kind: 'text', text: 'Preparation stopped before saving a draft.' });
      } else if (value.view.confirmation === 'saved') {
        const { review } = value.view;
        if (review) value.view.confirmation = review.eligible ? 'passed' : 'failed';
        appendMessage(row.owner_id, row.id, { id: `${row.run_id}-confirm`, role: 'host', kind: review ? 'review' : 'text',
          text: 'The draft was saved. Read its example checks before continuing.',
          ...(review && { receipt: { ...value.state.handles, evidenceId: review.evidenceId } }) });
      }
      db.prepare("UPDATE authoring_dispatches SET outcome='UNKNOWN' WHERE conversation_id=? AND owner_id=? AND outcome IS NULL").run(row.id, row.owner_id);
      db.prepare("UPDATE authoring_conversations SET status='INTERRUPTED',cancel_requested=1,state=?,view=? WHERE id=? AND run_id=?")
        .run(encode(value.state), encode(value.view), row.id, row.run_id);
    }
  });

  const cursor = value => Buffer.from(encode(value)).toString('base64url');
  function parseCursor(value, scope) {
    try {
      if (typeof value !== 'string' || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw 0;
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (cursor(parsed) !== value || parsed.scope !== scope) throw 0;
      return parsed;
    } catch { throw error(400, 'INVALID_TOOL_ARGUMENTS'); }
  }
  function messagePage(owner, id, before, maxBytes = 262144) {
    const row = rowFor(owner, id), link = linkFor(owner, id);
    if (!row || !link || !readableDefinition(decode(row).state.definitionId)) throw error(404, 'STALE_CONVERSATION');
    lifecycle.assertAvailable(owner, link.extension_id);
    const scope = encode(['messages', owner, id]);
    const anchor = before === undefined ? null : parseCursor(before, scope);
    if (anchor && (Object.keys(anchor).length !== 3 || !integer(anchor.sequence) || typeof anchor.inclusive !== 'boolean'
        || !db.prepare('SELECT 1 FROM authoring_messages WHERE conversation_id=? AND owner_id=? AND sequence=?').get(id, owner, anchor.sequence))) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const rows = db.prepare(`SELECT sequence,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?${anchor ? ` AND sequence${anchor.inclusive ? '<=' : '<'}?` : ''} ORDER BY sequence DESC`)
      .iterate(...[id, owner, ...(anchor ? [anchor.sequence] : [])]);
    return boundedMessages(rows, row => JSON.parse(row.payload),
      (row, inclusive) => cursor({ scope, sequence: row.sequence, inclusive }), maxBytes);
  }
  // Start with the item index so a sparse item does not scan the owner's other segments.
  const linkedSegments = `FROM extension_conversation_links l CROSS JOIN authoring_conversations c
    WHERE l.owner_id=? AND l.extension_id=? AND c.id=l.conversation_id AND c.owner_id=l.owner_id`;
  const segmentOrder = ' ORDER BY c.created_at DESC,c.id DESC';
  const latestSegment = (owner, extensionId) => db.prepare(`SELECT c.* ${linkedSegments}${segmentOrder} LIMIT 1`).get(owner, extensionId);
  const running = row => ['RUNNING', 'CANCELLING'].includes(row.status);
  function transportMatches(state) {
    const transport = state.transport;
    return !transport || (transport.provider === config.provider && transport.model === config.model
      && (transport.settingsRevision ?? null) === (config.settingsRevision ?? null));
  }
  function* itemMessageRows(owner, extensionId, anchor) {
    const segments = db.prepare(`SELECT c.id,c.created_at ${linkedSegments}${anchor ? ' AND (c.created_at,c.id)<=(?,?)' : ''}${segmentOrder}`)
      .iterate(owner, extensionId, ...(anchor ? [anchor.createdAt, anchor.conversationId] : []));
    for (const segment of segments) {
      const boundary = anchor?.conversationId === segment.id ? anchor : null;
      const rows = db.prepare(`SELECT sequence,payload FROM authoring_messages WHERE conversation_id=? AND owner_id=?
        ${boundary ? `AND sequence${boundary.inclusive ? '<=' : '<'}?` : ''} ORDER BY sequence DESC`)
        .iterate(segment.id, owner, ...(boundary ? [boundary.sequence] : []));
      for (const row of rows) yield { ...row, conversationId: segment.id, createdAt: segment.created_at };
    }
  }
  function transcript(owner, extensionId, before, maxBytes = 262144) {
    lifecycle.assertAvailable(owner, extensionId);
    const scope = encode(['transcript', owner, extensionId]);
    const anchor = before === undefined ? null : parseCursor(before, scope);
    if (anchor && (Object.keys(anchor).length !== 5 || !integer(anchor.createdAt) || !token(anchor.conversationId)
        || !integer(anchor.sequence) || typeof anchor.inclusive !== 'boolean'
        || !db.prepare(`SELECT 1 ${linkedSegments} AND c.id=? AND c.created_at=? AND EXISTS (
          SELECT 1 FROM authoring_messages m WHERE m.conversation_id=c.id AND m.owner_id=c.owner_id AND m.sequence=?)`)
          .get(owner, extensionId, anchor.conversationId, anchor.createdAt, anchor.sequence))) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    return boundedMessages(itemMessageRows(owner, extensionId, anchor),
      row => ({ ...JSON.parse(row.payload), conversationId: row.conversationId }),
      ({ conversationId, createdAt, sequence }, inclusive) => cursor({ scope, conversationId, createdAt, sequence, inclusive }), maxBytes);
  }
  function boundedMessages(rows, readMessage, messageCursor, maxBytes) {
    const messages = []; let next = null, first;
    for (const row of rows) {
      const message = readMessage(row);
      const candidate = messageCursor(row, false);
      if (length({ messages: [message, ...messages], next: candidate }) > maxBytes || messages.length >= 20) {
        next = messages.length ? first : messageCursor(row, true); break;
      }
      messages.unshift(message); first = candidate;
    }
    return { messages, next };
  }
  function appendMessage(owner, id, message) {
    if (db.prepare('SELECT 1 FROM authoring_messages WHERE conversation_id=? AND message_id=?').get(id, message.id)) return;
    const sequence = db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM authoring_messages WHERE conversation_id=?').get(id).n;
    db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)').run(id, owner, sequence, message.id, encode(message));
  }
  function dto(row, bounded = true) {
    const { state, operations, view } = decode(row), link = row.extension_id ? { extension_id: row.extension_id, purpose: row.purpose } : linkFor(row.owner_id, row.id);
    if (!link || !readableDefinition(state.definitionId)) throw error(404, 'STALE_CONVERSATION');
    const current = lifecycle.state(row.owner_id, link.extension_id);
    const retired = state.definitionId !== TASK_DEFINITION || current.retired;
    let review = view.review ?? null;
    if (review) review = { revisionId: review.revisionId, draftVersion: review.draftVersion, suiteDigest: review.suiteDigest,
      evidenceId: review.evidenceId, eligible: !retired && !current.evidence?.outdatedTags
        && review.eligible === true && same(review, draftHandles(current)) };
    const result = { id: row.id, version: row.version, status: row.status, runId: row.run_id,
      operation: operation(operations.at(-1).id, operations.at(-1).runId, operations.at(-1).version), messages: [], messagesBefore: null,
      extensionId: link.extension_id, purpose: link.purpose, retired,
      code: view.code ? codeFor(view.code) : null, review, draft: state.handles ?? { revisionId: null, draftVersion: 0, suiteDigest: null },
      ...(view.confirmation && { confirmation: view.confirmation }),
       offer: row.status === 'AWAITING_USER' && view.proposal && !retired && same(state.handles, draftHandles(current))
         && selectionGeneration(row.owner_id, current, view.proposal.hookId) === view.proposal.selectionGeneration
        ? { digest: digest(json(view.proposal)), summary: view.proposal.summary } : null,
      selection: { revisionId: current.selection.revision?.id ?? null, generation: current.selection.generation } };
    if (bounded) {
      const page = messagePage(row.owner_id, row.id, undefined, 131072 - length(result) - 64);
      result.messages = page.messages; result.messagesBefore = page.next;
      if (length(result) > 131072) throw error(413, 'BYTE_LIMIT');
    }
    return result;
  }
  function read(owner, id) { const row = rowFor(owner, id); if (!row) throw error(404, 'STALE_CONVERSATION'); return dto(row); }
  function list(owner, extensionId, before) {
    const item = extensionId === undefined ? null : lifecycle.state(owner, extensionId);
    const scope = encode(['conversations', owner, extensionId ?? null]), anchor = before === undefined ? null : parseCursor(before, scope);
    const filter = extensionId === undefined ? '' : ' AND l.extension_id=?';
    const args = [owner, ...(extensionId === undefined ? [] : [extensionId])];
    if (anchor && (Object.keys(anchor).length !== 3 || !token(anchor.id) || !integer(anchor.createdAt)
        || !db.prepare(`SELECT 1 FROM authoring_conversations c JOIN extension_conversation_links l ON l.conversation_id=c.id AND l.owner_id=c.owner_id WHERE c.owner_id=?${filter} AND c.id=? AND c.created_at=?`).get(...args, anchor.id, anchor.createdAt))) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const query = `SELECT c.*,l.extension_id,l.purpose FROM authoring_conversations c JOIN extension_conversation_links l ON l.conversation_id=c.id AND l.owner_id=c.owner_id WHERE c.owner_id=?${filter} AND EXISTS(SELECT 1 FROM extensions e WHERE e.owner_id=l.owner_id AND e.id=l.extension_id AND e.deleted_at IS NULL)`;
    const rows = db.prepare(`${query}${anchor ? ' AND (c.created_at<? OR (c.created_at=? AND c.id<?))' : ''} ORDER BY c.created_at DESC,c.id DESC LIMIT 21`)
      .all(...args, ...(anchor ? [anchor.createdAt, anchor.createdAt, anchor.id] : []));
    const page = rows.slice(0, 20), last = page.at(-1);
    const latest = item && latestSegment(owner, extensionId), saved = latest && decode(latest).state;
    // The item transcript carries messages; the current segment supplies execution metadata.
    const current = saved?.definitionId === TASK_DEFINITION && (running(latest)
      || item.retired === false && same(saved.handles, draftHandles(item)) && transportMatches(saved)) ? dto(latest, false) : null;
    const result = { availability: availability(), conversations: page.map(row => ({ id: row.id, version: row.version, status: row.status,
      extensionId: row.extension_id, purpose: row.purpose,
      runId: row.run_id, creationOperationId: row.creation_operation_id, operationId: decode(row).operations.at(-1).id })),
    next: rows.length > page.length ? cursor({ scope, id: last.id, createdAt: last.created_at }) : null,
    current };
    if (item) result.transcript = transcript(owner, extensionId, undefined, 262144 - length({ ...result, transcript: null }) + 4);
    return result;
  }
  function assertLease(lease) { if (!lease || !token(lease.sessionId) || lease.current() !== true) stop('STALE_CONTEXT'); }
  function validate(input) {
    if (!object(input) || Object.keys(input).length !== (Object.hasOwn(input, 'intent') ? 7 : 6) || !['conversationId', 'operationId', 'text', 'expectedVersion', 'expectedDraftVersion', 'target'].every(key => Object.hasOwn(input, key))
        || Object.hasOwn(input, 'intent') && !['auto', 'discuss', 'prepare'].includes(input.intent)
        || !(input.conversationId === null || token(input.conversationId)) || !token(input.operationId)
        || typeof input.text !== 'string' || !input.text.isWellFormed() || !input.text.trim() || Buffer.byteLength(input.text) > 8192
        || !integer(input.expectedVersion) || !integer(input.expectedDraftVersion)) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const target = input.target;
    if (!object(target) || !['create', 'revise', 'resume'].includes(target.kind)) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const fields = target.kind === 'create' ? ['kind'] : target.kind === 'resume' ? ['kind', 'extensionId'] : ['kind', 'extensionId', 'baseRevisionId', 'selectionGeneration'];
    if (Object.keys(target).length !== fields.length || !fields.every(key => Object.hasOwn(target, key))
        || target.kind !== 'create' && !token(target.extensionId)
        || target.kind === 'revise' && (!(target.baseRevisionId === null || token(target.baseRevisionId)) || !integer(target.selectionGeneration))
        || (target.kind === 'resume') !== (input.conversationId !== null)) throw error(400, 'INVALID_TOOL_ARGUMENTS');
  }
  // The first Personal conversations stay readable. An exact earlier Send returns its receipt; nothing new starts here.
  function turn(owner, input, lease) {
    validate(input); assertLease(lease);
    const row = input.conversationId ? rowFor(owner, input.conversationId)
      : db.prepare('SELECT * FROM authoring_conversations WHERE owner_id=? AND creation_operation_id=?').get(owner, input.operationId);
    if (input.conversationId && !row) throw error(404, 'STALE_CONVERSATION');
    const receipt = row && db.prepare('SELECT * FROM authoring_operations WHERE conversation_id=? AND owner_id=? AND operation_id=?').get(row.id, owner, input.operationId);
    if (!receipt) throw new AppError(409, 'Start a new customization in Shared Studio.');
    if (receipt.body_hash !== digest(Buffer.from(json(input)))) throw error(409, 'STALE_CONVERSATION');
    const link = linkFor(owner, row.id);
    if (link) lifecycle.assertAvailable(owner, link.extension_id, true);
    return { operation: operation(receipt.operation_id, receipt.run_id, receipt.admitted_version), conversation: dto(row) };
  }
  function confirm(owner, id, input, lease) {
    assertLease(lease);
    if (!object(input) || Object.keys(input).length !== 3 || !token(input.runId) || !integer(input.expectedVersion)
        || !/^sha256:[a-f0-9]{64}$/.test(input.offerDigest)) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const link = linkFor(owner, id);
    if (!rowFor(owner, id) || !link) throw error(404, 'STALE_CONVERSATION');
    lifecycle.assertWritable(owner, link.extension_id);
    throw error(409, 'STALE_CONVERSATION'); // Its session ended with the earlier app.
  }
  function cancel(owner, id, input, lease) {
    assertLease(lease);
    if (!object(input) || Object.keys(input).length !== 2 || !token(input.runId) || !integer(input.expectedVersion)) throw error(400, 'INVALID_TOOL_ARGUMENTS');
    const row = rowFor(owner, id), link = linkFor(owner, id);
    if (!row || !link || decode(row).state.definitionId !== TASK_DEFINITION) throw error(404, 'STALE_CONVERSATION');
    lifecycle.assertAvailable(owner, link.extension_id);
    if (row.run_id !== input.runId || row.version !== input.expectedVersion) throw error(409, 'STALE_CONVERSATION');
    if (['RUNNING', 'CANCELLING'].includes(row.status)) {
      const running = live.get(input.runId);
      db.prepare("UPDATE authoring_conversations SET cancel_requested=1,status='CANCELLING' WHERE id=? AND owner_id=? AND run_id=? AND version=?")
        .run(id, owner, input.runId, input.expectedVersion);
      running?.controller.abort();
    }
    return read(owner, id);
  }
  const scopedTurns = {
    db, live, safeMessage, codeFor,
    availability,
    provider() {
      const { status, provider, model, apiKey } = config;
      let estimate;
      const native = createAuthoringProvider({ status, provider, model, apiKey }, { fetchImpl,
        onUsage: usage => { estimate = estimateAuthoringMicros(provider, usage); },
      });
      return { ...native, takeEstimate() { const value = estimate; estimate = undefined; return value; } };
    },
    recordDispatchResult,
    reserve() {
      const micros = config.reserveMicros;
      if (!integer(micros) || !micros || effectiveHeld() + micros > config.maxMicros) return false;
      db.prepare('UPDATE authoring_budget SET reserved_micros=? WHERE id=1').run(held() + micros);
      return micros;
    },
  };
  const team = teamCapability && createTeamAuthoringTurns({
    ...scopedTurns, capability: teamCapability,
    availability: () => ({ available: false, code: 'LEGACY_CUSTOMIZATION_RETIRED' }),
    access(actor, projectId, lease) {
      if (closing || !lease || !token(lease.sessionId) || lease.current() !== true) throw error(401, 'STALE_CONTEXT');
      if (projectAccess(db, actor, projectId, true).mode !== 'TEAM') throw error(404, 'STALE_CONTEXT');
    },
  });
   const shared = sharedCompletionCompiler !== undefined && sharedCompletionAuthoring({ db, lifecycle, teamCapability, live,
     preparationFor, preparationAdapter: ready && sharedCompletionCompiler ? preparationAdapter : undefined,
    assertLease: lease => { if (closing) stop('STALE_CONTEXT'); assertLease(lease); }, fault: checkpointFault });
  const sharedTurns = shared ? createScopedAuthoringTurns({ ...scopedTurns, access: shared.access, shared, authoring,
    availability: () => ({ ...availability(), ...(preparationAdapter?.tasks && { tasks: true }) }) }) : null;
  return {
    list, read, turn, confirm, cancel, availability, allowance, messages: messagePage, transcript, team,
    ...(sharedTurns && { sharedCompletion: { ...sharedTurns,
       review: shared.review, decide: shared.decide, offerReady: shared.offerReady,
        settingsPreview: shared.settingsPreview, applySettings: shared.applySettings, settingsReceipt: shared.settingsReceipt,
        settleSettingsDecision: shared.settleSettingsDecision,
       useSavedSettings: shared.useSavedSettings, allowsCombinedDecisions: shared.allowsCombinedDecisions } }),
    assertItemIdle(owner, extensionId) {
      if ([...live.values()].some(ctx => ctx.owner === owner && ctx.extensionId === extensionId)) {
        const failure = new AppError(409, 'Open this customization and use Stop, then wait for authoring to settle before deleting it.');
        failure.code = 'CUSTOMIZATION_BUSY'; throw failure;
      }
    },
    recover(owner, input) {
      validate(input);
      const row = input.conversationId ? rowFor(owner, input.conversationId)
        : db.prepare('SELECT * FROM authoring_conversations WHERE owner_id=? AND creation_operation_id=?').get(owner, input.operationId);
      const receipt = row && db.prepare('SELECT * FROM authoring_operations WHERE conversation_id=? AND owner_id=? AND operation_id=?').get(row.id, owner, input.operationId);
      if (!receipt) throw error(404, 'STALE_CONVERSATION');
      if (receipt.body_hash !== digest(Buffer.from(json(input)))) throw error(409, 'STALE_CONVERSATION');
      const link = linkFor(owner, row.id);
      if (!link || input.target.kind !== 'create' && input.target.extensionId !== link.extension_id) throw error(404, 'STALE_CONVERSATION');
      lifecycle.assertAvailable(owner, link.extension_id, true);
      return { operation: operation(receipt.operation_id, receipt.run_id, receipt.admitted_version), conversation: dto(row) };
    },
    configure(next, persist) {
      if (closing || live.size) throw error(409, 'AI_BUSY');
      if (next.status !== 'ready') throw error(400, 'AI_CONFIG_INVALID');
      if (next.maxMicros < effectiveHeld()) throw error(409, 'SPEND_LIMIT');
      // No await: admission, persistence and installation share one event-loop turn.
      persist(); config = next;
    },
    invalidateSession(sessionId) {
      sharedTurns?.forgetDiscussion(sessionId);
      for (const ctx of live.values()) if (ctx.lease.sessionId === sessionId) {
        db.prepare("UPDATE authoring_conversations SET cancel_requested=1,status='CANCELLING' WHERE id=? AND run_id=?").run(ctx.id, ctx.runId);
        ctx.controller.abort();
      }
    },
    async wait(owner, id) { const row = rowFor(owner, id); if (!row) throw error(404, 'STALE_CONVERSATION'); await live.get(row.run_id)?.promise; return read(owner, id); },
    async close() { closing = true; const jobs = [...live.values()]; for (const ctx of jobs) ctx.controller.abort(); await Promise.allSettled(jobs.map(ctx => ctx.promise)); },
  };
}
