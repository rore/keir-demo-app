import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { digest, json } from './identity.mjs';
import { createCompiler } from './compiler.mjs';
import { clarificationTool, createAuthoringState, runAuthoringTurn } from './keir-authoring-agent.mjs';
import { AuthoringError } from './authoring-provider.mjs';
import { authoringTranscript } from './authoring-transcript.mjs';
import { miniAppAuthoringHandler, readAuthoringCatalog, resolvePublishedDefinition } from './mini-app-authoring.mjs';
import { validateScopedOperations } from './mini-app-preparation.mjs';
import { loadPreparationPacket, PACKET_PIN } from './preparation-packet.mjs';
import { checkReceipt, observe, readBundle, savedReceipt, verifyProposal } from './verification.mjs';

export { sqliteStore } from './sqlite.mjs';

const distribution = new URL('./dist/', import.meta.url);
async function packagedPacket() {
  const keys = ['manifestBytes', 'skillBytes', 'referenceBytes', 'toolBytes', 'semanticsBytes', 'reviewBytes'];
  const bytes = await Promise.all(keys.map(async key => [key, await readFile(new URL(key, distribution))]));
  const packet = await loadPreparationPacket({ ...Object.fromEntries(bytes), manifestDigest: PACKET_PIN });
  if (!packet) throw new AuthoringError('AUTHORING_GUIDE_UNAVAILABLE');
  return packet;
}

const requireState = ok => { if (!ok) throw new AuthoringError('STALE_CONTEXT'); };
const identity = value => digest(json(value));
const initial = () => ({ version: 0, messages: [], reservedMicros: 0, active: null, selection: 'UNINITIALIZED' });
const view = state => {
  const { version, messages, proposal, draft, active } = state;
  const summary = revision => revision && ({ revisionId: revision.revisionId, source: revision.source,
    bundleDigest: revision.bundleDigest, evidence: revision.evidence, approved: !!revision.approval });
  return { version, messages, proposal: proposal && { source: proposal.source }, draft: summary(draft), active: summary(active) };
};

// One store represents one host-selected policy scope. The host authenticates
// each request and atomically appends only if the previous version still matches.
export function createAuthoring({ host, store, provider, packet, compiler = createCompiler({}, {
  distributionDirectory: fileURLToPath(distribution),
}) }) {
  // The catalog is static for this store. Live session checks surround every command and dispatch.
  const scope = { target: host.id, authorize() { requireState(host.id === scope.target); } };
  const catalog = () => JSON.parse(readAuthoringCatalog(host, scope));
  const isolation = host.isolation();
  const resolveDefinition = (model, hook) => resolvePublishedDefinition(host, scope, catalog().entries, model, hook);
  const fingerprint = () => identity({ host: host.id, catalog: catalog(), isolation: host.isolation(), semantics: host.semantics() });
  function admitted(revision) {
    requireState(revision.hostId === host.id && revision.snapshot === fingerprint() && revision.isolationDigest === identity(isolation)
      && revision.sourceDigest === identity(revision.source)
      && revision.source.cases.length > 0);
    const bundle = readBundle({ programs: revision.source.programs, artifacts: revision.artifacts }, resolveDefinition);
    requireState(bundle.bundleDigest === revision.bundleDigest);
    return bundle;
  }
  function approved(revision) {
    const { revisionId, evidence, approval, bundleDigest } = revision;
    requireState(revisionId && evidence?.passed === true && evidence.eligible === true && evidence.revisionId === revisionId
      && evidence.id === evidence.evidenceId && evidence.sourceDigest === revision.sourceDigest
      && evidence.cases.length === revision.source.cases.length
      && evidence.cases.every((item, i) => item.caseDigest === identity(revision.source.cases[i]) && item.outcome.status === 'PASS')
      && evidence.bundleDigest === bundleDigest && approval?.evidenceId === evidence.id
      && approval.revisionId === revisionId && approval.digest === identity({ evidence, source: revision.source }));
    return admitted(revision);
  }
  async function send(state, input, session, write, current) {
    const { actor, sessionId, signal } = session;
    const guide = packet ?? await packagedPacket();
    const published = catalog(), snapshot = fingerprint();
    const prior = state.draft?.snapshot === snapshot ? state.draft.source : undefined;
    const described = guide.readHostSemantics(host.semantics(), published.entries);
    if (described.problem) throw new AuthoringError('HOST_RESULT_INVALID');
    const base = identity({ actor, sessionId, version: state.version, snapshot });
    const check = candidate => {
      signal?.throwIfAborted();
      requireState(snapshot === fingerprint() && (!candidate || candidate.base === base && candidate.snapshot === published.snapshot));
    };
    const handler = miniAppAuthoringHandler(guide, {
      compiler, check, hostId: host.id, target: scope.target, base, snapshot: () => snapshot, isolation,
      isolationDigest: identity(isolation), described: () => described, saved: () => prior?.cases ?? [], resolveDefinition,
      validatePlan(programs, cases) {
        validateScopedOperations(cases, isolation, published.entries);
        host.validatePlan?.({ programs, cases });
      },
      examine: (prepared, altered, { signal }) => verifyProposal(guide, prepared, altered, {
        hostId: host.id, compiler, resolveDefinition, check, signal,
        run: ({ programs, artifacts, scenario }) => observe(readBundle({ programs, artifacts }, resolveDefinition), scenario,
          { host, isolation, actor, target: host.id, signal }),
      }),
    });
    const ids = { ownerId: actor, sessionId, conversationId: host.id.replaceAll('.', '_'), runId: input.operationId };
    const turn = createAuthoringState(ids);
    const draft = { revisionId: state.draft?.revisionId ?? null, draftVersion: state.version, suiteDigest: prior ? identity(prior.cases) : null };
    const result = await runAuthoringTurn({
      provider, state: turn, signal, instructions: guide.instructions, discoverBeforeReply: true,
      input: { id: input.operationId, expectedVersion: 0, text: input.text },
      transcript: authoringTranscript([...state.messages].reverse().map(message => ({ payload: json(message) }))),
      host: { readDraft: () => draft, discover: () => ({ ...published, entries: described.entries, base, isolation, prior, semantics: described.semantics }) },
      tools: [clarificationTool, guide.prepareCandidateTool(isolation, described.entries, { snapshot: published.snapshot, base })],
      hostTools: { prepare_candidate: handler }, maxProviderCalls: 2, requireDiagnosedRepair: true,
      context: { ...ids, current, budget: { remainingMicros: provider.maxMicros - state.reservedMicros },
        async checkpoint({ checkpoint }) {
          check();
          if (checkpoint.phase === 'ADMIT') {
            delete state.proposal;
            state.messages = [...state.messages.slice(-18), { role: 'user', text: input.text }];
          }
          if (checkpoint.phase === 'DISPATCH' && checkpoint.kind === 'provider') state.reservedMicros += provider.reserveMicros;
          if (checkpoint.phase !== 'TERMINAL') await write(checkpoint);
        },
      },
    });
    if (result.status === 'BLOCKED' || result.status === 'CANCELLED') throw Object.assign(new AuthoringError(result.code), { diagnostics: result.diagnostics });
    check();
    state.messages.push({ role: 'assistant', text: result.message });
    if (result.proposal) state.proposal = { ...result.proposal, sourceDigest: identity(result.proposal.source) };
  }

  return {
    async read(session) {
      await session.authorize();
      const state = await store.read() ?? initial();
      await session.authorize();
      return view(state);
    },
    async selected() {
      const state = await store.read();
      requireState(state);
      if (state.selection === null && state.active === null) return null;
      requireState(state.active && state.selection === state.active.revisionId);
      const bundle = approved(state.active);
      return { revisionId: state.active.revisionId, evidenceId: state.active.evidence.id, bundleDigest: bundle.bundleDigest,
        manifestBytes: bundle.manifestBytes, artifacts: Object.fromEntries(Object.entries(bundle.bindings).map(([k, v]) => [k, v.artifact])) };
    },
    async command(session, input) {
      const { actor, sessionId, signal, authorize } = session;
      await authorize();
      const { action, operationId, version } = input;
      requireState([actor, sessionId, operationId].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value))
        && Number.isSafeInteger(version) && version >= 0);
      const request = identity({ actor, sessionId, input });
      const receipt = await store.receipt(operationId);
      const state = await store.read() ?? initial();
      await authorize();
      if (receipt) {
        requireState(receipt.request === request);
        return view(state);
      }
      requireState(state.version === version);
      async function current() {
        const latest = await store.read();
        await authorize();
        return !signal?.aborted && (latest?.version ?? 0) === state.version;
      }
      async function write(phase) {
        signal?.throwIfAborted();
        await authorize();
        const next = { ...state, version: state.version + 1, operationId, request, phase };
        const verify = async () => {
          await authorize();
          signal?.throwIfAborted();
          if (action === 'confirm' || action === 'check') admitted(state.draft);
          if (action === 'approve' || action === 'activate') approved(state.draft);
        };
        requireState(await store.append(next, verify));
        state.version = next.version;
      }
      if (action === 'send') await send(state, input, session, write, current);
      else if (action === 'confirm' || action === 'check') {
        if (action === 'confirm') {
          requireState(state.proposal);
          admitted(state.proposal);
          state.draft = { ...state.proposal, revisionId: randomUUID(), draftVersion: state.version + 1 };
          delete state.proposal;
          const { revisionId, draftVersion } = state.draft;
          await write(savedReceipt({ revisionId, draftVersion }));
        }
        const revision = state.draft;
        requireState(revision);
        const bundle = admitted(revision), cases = [];
        for (const scenario of revision.source.cases) {
          requireState(await current());
          cases.push(await observe(bundle, scenario, { host, isolation, actor, target: host.id, signal }));
        }
        admitted(revision);
        const outcomes = cases.map(item => item.outcome), passed = outcomes.every(result => result.status === 'PASS');
        const eligible = passed && Object.keys(bundle.bindings).every(hook =>
          cases.some(item => item.invocations.some(({ entrypoint }) => entrypoint === hook)));
        const proof = checkReceipt(revision.revisionId, revision.draftVersion, { passed, outcomes }, eligible);
        revision.evidence = { ...proof, id: proof.evidenceId, cases, bundleDigest: bundle.bundleDigest, sourceDigest: revision.sourceDigest };
        delete revision.approval;
      } else if (action === 'approve') {
        const draft = state.draft;
        requireState(draft?.evidence?.eligible && draft.evidence.passed);
        draft.approval = { actor, revisionId: draft.revisionId, evidenceId: draft.evidence.id,
          digest: identity({ evidence: draft.evidence, source: draft.source }) };
        approved(draft);
      } else if (action === 'activate') {
        requireState(state.draft);
        approved(state.draft);
        state.active = state.draft;
        state.selection = state.draft.revisionId;
      } else if (action === 'disable') {
        state.active = null;
        state.selection = null;
      }
      else throw new AuthoringError('INVALID_COMMAND');
      await write('COMPLETE');
      await authorize();
      return view(state);
    },
  };
}
