import { MAX_OUTPUT_TOKENS } from './authoring-config.mjs';
import { createHash } from 'node:crypto';
import { AuthoringError, abortable, providerDispatchFailure } from './authoring-provider.mjs';

const fail = code => { throw new AuthoringError(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = value => typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const digest = value => typeof value === 'string' && value.length === 71 && /^sha256:[0-9a-f]{64}$/.test(value);
const size = value => Buffer.byteLength(JSON.stringify(value));
const active = new Set();
const string = Object.freeze({ type: 'string' });
const tool = (name, description, properties) => Object.freeze({ name, description,
  parameters: Object.freeze({ type: 'object', properties: Object.freeze(properties), required: Object.freeze(Object.keys(properties)), additionalProperties: false }) });
export const clarificationTool = tool('ask_clarification', 'Ask one bounded question and pause until the person replies.', { question: string });

export function createAuthoringState({ ownerId, sessionId, conversationId, runId }, now = Date.now()) {
  if (![ownerId, sessionId, conversationId, runId].every(token) || !integer(now)) fail('CONTEXT_INVALID');
  return { ownerId, sessionId, conversationId, runId, version: 0, createdAt: now, activeMs: 0, status: 'IDLE',
    counts: { calls: 0, tools: 0, compiles: 0, simulations: 0, clarifications: 0, inputs: 0 },
    usage: { inputTokens: 0, outputTokens: 0, reservedMicros: 0 },
    inputIds: [], callIds: [], continuation: undefined, pending: undefined, handles: undefined,
    dispatchOrdinal: 0, inFlight: null, checkpoint: null, lastResult: null, evidenceHandle: null };
}

function handles(value) {
  if (!object(value) || !integer(value.draftVersion) || !(value.revisionId === null || token(value.revisionId))
      || !(value.suiteDigest === null || digest(value.suiteDigest))) fail('HOST_RESULT_INVALID');
  return { revisionId: value.revisionId, draftVersion: value.draftVersion, suiteDigest: value.suiteDigest };
}
const same = (left, right) => left.revisionId === right.revisionId && left.draftVersion === right.draftVersion && left.suiteDigest === right.suiteDigest;
function argumentsFor(call, tools) {
  const schema = tools.find(item => item.name === call.name)?.parameters;
  if (!schema) fail('INVALID_TOOL_ARGUMENTS');
  if (!object(call.arguments) || Object.keys(call.arguments).length !== schema.required.length
      || !schema.required.every(key => {
        const field = schema.properties[key], value = call.arguments[key];
        return Object.hasOwn(call.arguments, key) && (field.type === 'integer' ? integer(value)
          : field.type === 'string' ? typeof value === 'string'
            && (!field.enum || field.enum.includes(value)) : true); // Structured host arguments are validated by that host.
      })) fail('INVALID_TOOL_ARGUMENTS');
  return call.arguments;
}
function boundedText(value, max) {
  if (typeof value !== 'string' || !value.isWellFormed() || !value.trim() || Buffer.byteLength(value) > max) fail('INVALID_TOOL_ARGUMENTS');
  return value;
}
function diagnostics(value) {
  if (!Array.isArray(value) || !value.length || value.length > 16) fail('HOST_RESULT_INVALID');
  return value.map(item => {
    if (!object(item) || typeof item.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(item.code)
        || typeof item.path !== 'string' || item.path.length > 512) fail('HOST_RESULT_INVALID');
    const identifier = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
    const slot = item.code === 'NOMINAL_MISMATCH' && typeof item.parameter === 'string' && identifier.test(item.parameter)
      && typeof item.expectedType === 'string' && identifier.test(item.expectedType);
    return { code: item.code, path: item.path, ...(slot && { parameter: item.parameter, expectedType: item.expectedType }) };
  });
}

// The host owns state and budget. Await durable checkpoints and live ownership checks before dispatch.
export async function runAuthoringTurn({ provider, host, context, state, input, transcript, signal,
  instructions, tools, hostTools = {}, discoverBeforeReply = false,
  maxProviderCalls = Infinity, maxRepairs = 1, requireDiagnosedRepair = false }) {
  if (!instructions) return { status: 'BLOCKED', code: 'AUTHORING_GUIDE_UNAVAILABLE' };
  if (!object(context) || !object(state) || !integer(state.version) || !object(state.counts) || !object(state.usage)
      || !['inputTokens', 'outputTokens', 'reservedMicros'].every(key => integer(state.usage[key]))
      || !integer(state.dispatchOrdinal) || !Array.isArray(state.inputIds) || !Array.isArray(state.callIds)) return { status: 'BLOCKED', code: 'CONTEXT_INVALID' };
  const scope = JSON.stringify([state?.ownerId, state?.conversationId]);
  if (active.has(scope)) return { status: 'BLOCKED', code: 'AI_BUSY' };
  if (state.status === 'RUNNING') return { status: 'BLOCKED', code: 'RUN_INTERRUPTED' };
  const start = performance.now();
  const elapsed = () => Math.max(0, Math.ceil(performance.now() - start));
  let admitted = false, registered = false, journalOpen = false, checkpointFailed = false, recordedMs = 0;
  let renewals = 0, lastRenewal = '', lastTool = null;
  let repairOffer = null, repairs = 0;
  const settledFacts = new Map();
  const identity = Object.fromEntries(['ownerId', 'sessionId', 'conversationId', 'runId'].map(key => [key, state[key]]));
  const ownState = () => Object.entries(identity).every(([key, value]) => state[key] === value);
  const recordTime = () => {
    const total = elapsed(); state.activeMs += total - recordedMs; recordedMs = total;
  };
  const checkpoint = record => {
    recordTime();
    state.checkpoint = record;
    try {
      const result = context.checkpoint(state);
      if (result !== null && result !== undefined && typeof result.then === 'function') {
        return Promise.resolve(result).then(undefined, error => {
          checkpointFailed = true;
          if (error instanceof AuthoringError) throw error;
          const failure = new AuthoringError('TOOL_FAILED');
          if (error?.checkpointRolledBack === true) failure.checkpointRolledBack = true;
          throw failure;
        });
      }
      return undefined;
    } catch (error) {
      checkpointFailed = true;
      if (error instanceof AuthoringError) throw error;
      const failure = new AuthoringError('TOOL_FAILED');
      if (error?.checkpointRolledBack === true) failure.checkpointRolledBack = true;
      throw failure;
    }
  };
  const dispatch = (kind, callId) => {
    if (!integer(state.dispatchOrdinal + 1)) fail('BUDGET_EXHAUSTED');
    state.inFlight = { ordinal: ++state.dispatchOrdinal, kind, ...(callId && { callId }) };
    const saved = checkpoint({ phase: 'DISPATCH', ...state.inFlight });
    if (saved) return saved.then(() => { journalOpen = true; });
    journalOpen = true;
  };
  const resultCheckpoint = (outcome, estimatedMicros, providerFailure) => {
    const dispatched = state.inFlight;
    state.inFlight = null;
    try {
      const saved = checkpoint({ phase: 'RESULT', ...dispatched, outcome, ...(providerFailure && { providerFailure }),
        ...(outcome === 'SUCCESS' && dispatched.kind === 'provider' && integer(estimatedMicros) && estimatedMicros <= provider.reserveMicros && { estimatedMicros }) });
      if (saved) return saved.then(() => { journalOpen = false; }, error => { state.inFlight = dispatched; throw error; });
    }
    catch (error) { state.inFlight = dispatched; throw error; }
    journalOpen = false;
  };
  const terminal = async event => {
    if (!admitted) return event;
    if (!ownState()) return { status: 'BLOCKED', code: 'STALE_CONTEXT' };
    if (!['BLOCKED', 'CANCELLED'].includes(event.status)) await checkNow();
    state.continuation = undefined; state.pending = undefined;
    state.status = event.status; state.lastResult = event;
    try { await checkpoint({ phase: 'TERMINAL' }); return event; }
    catch (error) {
      const code = signal?.aborted ? 'CANCELLED' : error.code;
      const failure = { status: code === 'CANCELLED' ? 'CANCELLED' : 'BLOCKED', code };
      state.status = failure.status; state.lastResult = failure;
      return failure;
    }
  };
  const check = () => {
    if (signal?.aborted || state.status === 'CANCELLED') fail('CANCELLED');
    if (!ownState() || !['ownerId', 'sessionId', 'conversationId', 'runId'].every(key => token(state[key]) && context[key] === state[key])
        || typeof context.current !== 'function') fail('STALE_CONTEXT');
    const validate = value => {
      if (signal?.aborted || state.status === 'CANCELLED') fail('CANCELLED');
      if (!ownState() || !['ownerId', 'sessionId', 'conversationId', 'runId'].every(key => token(state[key]) && context[key] === state[key])) {
        fail('STALE_CONTEXT');
      }
      if (value !== true) fail('STALE_CONTEXT');
      if (!integer(state.createdAt) || !integer(state.activeMs)) fail('CONTEXT_INVALID');
    };
    const current = context.current();
    if (current !== null && current !== undefined && typeof current.then === 'function') return Promise.resolve(current).then(validate, () => fail('STALE_CONTEXT'));
    validate(current);
  };
  const checkNow = async () => { const pending = check(); if (pending) await pending; };
  const consume = key => {
    if (!integer(state.counts[key]) || !integer(state.counts[key] + 1)) fail('HOST_RESULT_INVALID');
    state.counts[key]++;
  };
  const combined = signal ?? new AbortController().signal;
  const wait = async work => {
    await checkNow();
    let result;
    try { result = await abortable(Promise.resolve().then(async () => { await checkNow(); return work(); }), combined); }
    catch (error) { if (combined.aborted) fail('CANCELLED'); throw error; }
    await checkNow(); return result;
  };
  const currentDraft = async () => {
    const actual = handles(await wait(() => host.readDraft()));
    if (state.handles && !same(actual, state.handles)) fail('STALE_DRAFT');
    state.handles = actual;
  };
  try {
    const initialCheck = check();
    if (initialCheck) await initialCheck;
    if (!object(host) || !['discover', 'readDraft'].every(key => typeof host[key] === 'function')
        || !object(provider) || typeof provider.complete !== 'function' || !integer(provider.reserveMicros) || !provider.reserveMicros
        || !integer(provider.maxMicros) || !object(context.budget) || !integer(context.budget.remainingMicros)
        || context.budget.remainingMicros > provider.maxMicros || typeof context.checkpoint !== 'function') fail('CONFIG_INVALID');
    if (!object(input) || !token(input.id) || input.expectedVersion !== state.version) fail('STALE_CONVERSATION');
    state.continuation = undefined; state.pending = undefined; delete state.contextFull;
    boundedText(input.text, 8192);
    if (state.inputIds.includes(input.id)) fail('DUPLICATE_INPUT');
    consume('inputs'); state.inputIds.push(input.id); state.version++;
    state.status = 'RUNNING'; active.add(scope); registered = true;
    await checkpoint({ phase: 'ADMIT' });
    admitted = true;
    await currentDraft();
    const discover = async () => {
      const facts = await wait(() => host.discover());
      await currentDraft();
      if (!object(facts) || size(facts) > 131072) fail('CONTEXT_LIMIT');
      if (facts.currentDraft && !same(handles(facts.currentDraft), state.handles)) fail('STALE_DRAFT');
      return facts;
    };
    const normalMessage = async renewedContext => {
       const facts = discoverBeforeReply && !renewedContext ? await discover() : null;
       const history = typeof transcript === 'function' ? transcript(facts ?? renewedContext?.currentContext) : transcript;
       return history?.messages.length || history?.truncated || renewedContext || facts
         ? JSON.stringify({ ...(history && { transcript: history }),
          ...(facts && { currentContext: facts }), currentUserMessage: input.text,
          ...(renewedContext && { renewedContext }) }) : input.text;
    };
    const renew = async request => {
      if (journalOpen || checkpointFailed || state.inFlight || state.checkpoint?.phase !== 'RESULT'
          || !['SUCCESS', 'REJECTED'].includes(state.checkpoint.outcome) || renewals >= 4) fail('CONTEXT_LIMIT');
      await checkNow(); await currentDraft();
      const currentContext = await discover();
       const renewedContext = { currentContext, lastTool,
        settledFacts: [...settledFacts.values()].filter(value => value !== lastTool) };
      const fingerprint = createHash('sha256').update(JSON.stringify(renewedContext)).digest('hex');
      if (fingerprint === lastRenewal) fail('CONTEXT_LIMIT');
      const fresh = { ...request, input: await normalMessage(renewedContext), continuation: undefined, toolResult: undefined };
      if (typeof provider.preflight === 'function') provider.preflight(fresh);
      else if (size({ input: fresh.input, tools: fresh.tools, instructions: fresh.instructions }) > 131072) fail('CONTEXT_LIMIT');
      await checkNow();
      // Drop the entire native chain, including its opaque reasoning and call/result pairs, together.
      // The fresh user-data envelope contains only settled facts; no tool is dispatched to renew it.
      state.continuation = undefined; state.pending = undefined; delete state.contextFull;
      renewals++; lastRenewal = fingerprint;
      return fresh;
    };
    let message = await normalMessage();
    const callsBeforeSend = state.counts.calls;
    for (;;) {
      await checkNow();
      if (state.counts.calls - callsBeforeSend >= maxProviderCalls) fail('BUDGET_EXHAUSTED');
      let request = { input: message, continuation: state.continuation, toolResult: state.pending,
         tools: repairOffer ? tools.filter(item => item.name === repairOffer.name) : tools,
         instructions, signal: combined };
      if (state.contextFull) request = await renew(request);
      else if (typeof provider.preflight === 'function') {
        try { provider.preflight(request); }
        catch (error) {
          if (!(error instanceof AuthoringError) || error.code !== 'CONTEXT_LIMIT') throw error;
          // Optional host context must never block a request that fits without it.
          if (host.omitOptionalContext?.() && !request.continuation && !request.toolResult) {
            request = { ...request, input: message = await normalMessage() };
            provider.preflight(request);
          } else request = await renew(request);
        }
      }
      await checkNow(); consume('calls');
      if (context.budget.remainingMicros < provider.reserveMicros) fail('SPEND_LIMIT');
      if (!integer(state.usage.reservedMicros + provider.reserveMicros)) fail('BUDGET_EXHAUSTED');
      // Synchronous reservation is shared across runs; uncertain requests retain it.
      context.budget.remainingMicros -= provider.reserveMicros;
      state.usage.reservedMicros += provider.reserveMicros;
      try { await dispatch('provider'); await checkNow(); }
      catch (error) {
        if (error.checkpointRolledBack === true) {
          context.budget.remainingMicros += provider.reserveMicros;
          state.usage.reservedMicros -= provider.reserveMicros;
        }
        throw error;
      }
      const response = await wait(() => provider.complete(request));
      if (!object(response) || !Array.isArray(response.calls) || response.calls.length > 1 || typeof response.text !== 'string'
          || size(response) > 262144 || !object(response.usage) || !integer(response.usage.inputTokens) || !integer(response.usage.outputTokens)
          || response.usage.inputTokens > 135168 || response.usage.outputTokens > MAX_OUTPUT_TOKENS) fail('PROVIDER_RESPONSE_INVALID');
      await currentDraft();
      state.usage.inputTokens += response.usage.inputTokens; state.usage.outputTokens += response.usage.outputTokens;
      state.continuation = response.continuation; state.pending = undefined; message = undefined;
      await resultCheckpoint('SUCCESS', response.estimatedMicros);
      if (repairOffer && response.calls[0]?.name !== repairOffer.name) {
        const { code, diagnostics, fallback } = repairOffer;
        return await terminal(fallback ?? { status: 'BLOCKED', code, ...(diagnostics && { diagnostics }) });
      }
      if (!response.calls.length) return await terminal({ status: 'IDLE', message: response.text });
      const call = response.calls[0];
      await checkNow(); consume('tools');
      if (!token(call?.id) || state.callIds.includes(call.id)) fail('PROVIDER_RESPONSE_INVALID');
      state.callIds.push(call.id);
       if (call.name === 'ask_clarification') consume('clarifications');
      await dispatch('tool', call.id);
      let output, event, outcome = 'SUCCESS';
      try {
        await checkNow();
        const hostTool = Object.hasOwn(hostTools, call.name) ? hostTools[call.name] : null;
        const args = argumentsFor(call, tools);
        if (call.name === 'ask_clarification') {
          const question = boundedText(args.question, 2048);
          state.pending = { id: call.id, output: JSON.stringify({ status: 'AWAITING_USER' }) };
          event = { status: 'AWAITING_USER', message: question };
        } else if (hostTool) {
          const result = await wait(() => hostTool.run(host, args, { draft: { ...state.handles }, signal: combined }));
           await currentDraft();
           output = result.output;
          if (result.event) {
            if (size(result.event) > 131072) fail('BYTE_LIMIT');
            state.pending = { id: call.id, output: JSON.stringify(result.event.result) };
             event = result.event.terminal;
          }
        } else fail('INVALID_TOOL_ARGUMENTS');
        if (!event) {
          if (size(output) > 131072) fail('BYTE_LIMIT');
          state.pending = { id: call.id, output: JSON.stringify({ ok: true, result: output }) };
        } else if (size(event) > 131072) fail('BYTE_LIMIT');
      } catch (error) {
        if (!(error instanceof AuthoringError) || error.code !== 'INVALID_TOOL_ARGUMENTS') throw error;
        const offer = Object.hasOwn(hostTools, call.name) ? hostTools[call.name] : null;
        const offerCode = offer?.invalidOfferCode;
         const next = typeof error.repairHint === 'string' && error.repairHint.isWellFormed()
           && Buffer.byteLength(error.repairHint) <= 4096 && error.repairHint;
         const remaining = offerCode && repairs < maxRepairs && !error.stopRepair && (!requireDiagnosedRepair || next) ? 1 : 0;
         const issues = offerCode && diagnostics(error.diagnostics ?? [{ code: 'INVALID_TOOL_ARGUMENTS', path: '/arguments' }]);
         if (offerCode) {
          const retained = offer.retainOfferDiagnostic ? { diagnostics: issues } : {};
          // A usable proposal stays available when the attempt to improve it comes to nothing, unless the tool withdraws it.
          const fallback = error.fallback ?? repairOffer?.fallback;
          repairOffer = { name: call.name, code: offerCode, ...retained, ...(fallback && { fallback }) };
          if (remaining) repairs++;
          else event = fallback || { status: 'BLOCKED', code: offerCode, ...retained };
         } else if (requireDiagnosedRepair) event = { status: 'BLOCKED', code: 'INVALID_TOOL_ARGUMENTS' };
        state.pending = { id: call.id, output: JSON.stringify({ ok: false, code: error.code,
           ...(offerCode && { saved: false, diagnostics: issues,
              remainingAttempts: remaining, ...(remaining && { next: next || 'Correct only the reported format or field, keep the same agreed behavior, and call this tool once more.' }) }) }) };
        outcome = 'REJECTED';
      }
      const settled = { name: call.name, ...(!(outcome === 'REJECTED' && repairOffer?.name === call.name) && { arguments: call.arguments }), outcome,
        result: state.pending ? JSON.parse(state.pending.output) : event };
      if (size({ continuation: state.continuation, pending: state.pending }) > 262144) {
        state.continuation = undefined; state.pending = undefined; state.contextFull = true;
      }
      await resultCheckpoint(outcome);
      const key = JSON.stringify(settled);
      lastTool = settledFacts.get(key) ?? settled;
      if (!event) settledFacts.set(key, lastTool);
      if (event) return await terminal(event);
    }
  } catch (error) {
    const code = error instanceof AuthoringError ? error.code : 'TOOL_FAILED';
    const status = code === 'CANCELLED' ? 'CANCELLED' : 'BLOCKED';
    const retained = code === 'PROVIDER_REPLY_BODY_INTERRUPTED' && state.inFlight?.kind === 'provider'
      ? repairOffer?.diagnostics : undefined;
    if (journalOpen && !checkpointFailed && ownState()) {
      const providerFailure = state.inFlight?.kind === 'provider' ? providerDispatchFailure(error) : undefined;
      try {
        const current = context.current();
        if (await current === true) await resultCheckpoint('UNKNOWN', undefined, providerFailure);
      } catch { /* The host finalizer retains an unresolved dispatch. */ }
    }
    return await terminal({ status, code, ...(retained && { diagnostics: retained }) });
  } finally {
    if (admitted && ownState()) {
      recordTime();
      state.continuation = undefined; state.pending = undefined;
    }
    if (registered) active.delete(scope);
  }
}
