import { compareMiniApp } from '@keir/runtime-node/mini-app';
import { randomUUID } from 'node:crypto';
import { AuthoringError } from './authoring-provider.mjs';
import { admitPublishedMiniApp, compileBatchInTurn, PreparationError } from './mini-app-preparation.mjs';
import { digest, json } from './identity.mjs';

export function verifyProposal(packet, prepared, altered, { compiler, resolveDefinition, hostId, check, signal, run }) {
  return packet.verifyExamples(prepared, altered, {
    run,
    async compile(copies, deadline) {
      const definitions = prepared.programs.map(({ model, entrypoint }) => resolveDefinition(model, entrypoint));
      const compiled = await compileBatchInTurn(compiler, copies.map(({ index, program }) => ({ source: Buffer.from(program.source), definition: definitions[index] })),
        { signal, deadline, ...(hostId && { resolveTrustedDefinition: pins => resolveDefinition(pins.modelRef.digest, pins.hook) }) });
      return compiled.map(({ artifact }) => artifact && Buffer.from(artifact).toString('utf8'));
    },
    check(error) {
      if (!error) check();
      else if (signal?.aborted || error instanceof AuthoringError) throw error;
    },
  });
}

export function readBundle({ programs, artifacts }, resolveDefinition) {
  const bytes = Object.fromEntries(Object.entries(artifacts).map(([hook, value]) => [hook, Buffer.from(value)]));
  return admitPublishedMiniApp(programs, bytes, resolveDefinition, true);
}

export function validInvocations(bundle, actions, invocations, isolation) {
  if (!Array.isArray(invocations) || invocations.length > actions.length * Object.keys(bundle.bindings).length) return false;
  const seen = new Set();
  let previous = -1;
  for (const invocation of invocations) {
    if (!invocation || Object.keys(invocation).length !== 2) return false;
    const { step, entrypoint } = invocation;
    const index = actions.findIndex(action => action.id === step);
    if (index < 0 || index < previous || typeof entrypoint !== 'string' || !Object.hasOwn(bundle.bindings, entrypoint)) return false;
    if (isolation && !isolation.operations.find(({ id }) => id === actions[index].operation)?.entrypoints?.includes(entrypoint))
      return false;
    const identity = json([step, entrypoint]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    previous = index;
  }
  return true;
}

export async function observeHost(bundle, { initial, actions, caseDigest, host, isolation, actor, target, signal, check }) {
  const artifacts = Object.fromEntries(Object.entries(bundle.bindings).map(([name, binding]) => [name, Buffer.from(binding.artifact)]));
  const result = await host.observeCase({ actor, target, signal, initial: structuredClone(initial), actions: structuredClone(actions),
    caseDigest, artifacts, manifestBytes: Buffer.from(bundle.manifestBytes) });
  signal?.throwIfAborted();
  check?.();
  if (result?.bundleDigest !== bundle.bundleDigest || result.caseDigest !== caseDigest)
    throw new PreparationError('ARTIFACT_MISMATCH', '/cases');
  const { rows, invocations } = result;
  if (!validInvocations(bundle, actions, invocations, isolation)) throw new PreparationError('INVALID_INVOCATION_EVIDENCE', '/cases');
  host.validateTrace?.({ actions, invocations, rows });
  return result;
}

export async function observe(bundle, scenario, options) {
  const { initial, actions, expected } = scenario;
  const caseDigest = digest(json(scenario));
  const { rows, invocations } = await observeHost(bundle, { ...options, initial, actions, caseDigest });
  const identity = { bundleDigest: bundle.bundleDigest, caseDigest };
  const outcome = compareMiniApp({ ...identity, rows: expected }, { ...identity, rows });
  return { caseDigest, rows, invocations, outcome };
}

export function savedReceipt(identity) {
  return { status: 'SAVED_UNCHECKED', evidenceId: null, passed: null, eligible: null, ...identity };
}

// The caller commits this receipt in the same transaction as the report.
export function checkReceipt(revisionId, draftVersion, report, eligible) {
  return { revisionId, draftVersion, evidenceId: randomUUID(), passed: report.passed, eligible,
    status: report.passed ? 'CHECKED' : report.outcomes.some(({ status }) => status === 'FAIL') ? 'CHECK_FAILED' : 'CHECK_INCONCLUSIVE' };
}
