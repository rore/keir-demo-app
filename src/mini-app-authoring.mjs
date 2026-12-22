import { AuthoringError } from './authoring-provider.mjs';
import { digest, json } from './extension-catalog.mjs';
import { PREPARED_MINI_APP, PreparationError, preparePublishedMiniApp } from './mini-app-preparation.mjs';
export function readAuthoringCatalog(publisher, scope) {
  scope.authorize();
  const catalog = publisher.discover(scope);
  if (!catalog || typeof catalog.snapshot !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(catalog.snapshot)
      || !['COMPLETE', 'PARTIAL', 'UNAVAILABLE'].includes(catalog.status) || !Array.isArray(catalog.entries)
      || catalog.entries.length > 64 || catalog.status === 'UNAVAILABLE' && catalog.entries.length)
    throw new AuthoringError('HOST_RESULT_INVALID');
  const encoded = json({ snapshot: catalog.snapshot, status: catalog.status, entries: catalog.entries });
  if (Buffer.byteLength(encoded) > 32768) throw new AuthoringError('CONTEXT_LIMIT');
  scope.authorize();
  return encoded;
}

export function resolvePublishedDefinition(adapter, scope, entries, model, entrypoint) {
  const entry = entries.find(entry => entry.model?.digest === model && Object.hasOwn(entry.entrypoints ?? {}, entrypoint));
  if (!entry) return null;
  scope.authorize();
  const definition = adapter.resolveDefinition({ ...scope, model, entrypoint });
  if (!(definition?.dcmBytes instanceof Uint8Array) || digest(definition.dcmBytes) !== model || definition.pins?.modelRef?.digest !== model
      || definition.pins?.hook !== entrypoint) return null;
  const { format, domain, types, entrypoints, capabilities } = JSON.parse(definition.dcmBytes);
  return format === 'keir-dcm/4'
    && json(entry) === json({ model: definition.pins.modelRef, format, domain, types, entrypoints, capabilities })
    ? definition : null;
}

export function canPrepareWith(adapter) {
  return ['isolation', 'resolveDefinition', 'validatePlan', 'confirm'].every(name => typeof adapter?.[name] === 'function');
}

export function authorizedSelectionHook(hook, selections, entries) {
  return typeof hook === 'string' && !!selections && Object.hasOwn(selections, hook)
    && entries.some(entry => Object.hasOwn(entry?.entrypoints ?? {}, hook));
}

function repairIdentity(candidate, { index, path }) {
  const copy = structuredClone(candidate);
  const program = copy.programs[index];
  let source;
  try { source = JSON.parse(program?.source); } catch { return null; }
  const field = path.at(-1);
  const parent = path.slice(0, -1).reduce((value, key) => Object.hasOwn(value ?? {}, key) ? value[key] : null, source);
  if (!Object.hasOwn(parent ?? {}, field) || !Object.hasOwn(parent[field] ?? {}, 'literal')) return null;
  // A mechanical correction may annotate the literal, but cannot replace its value or any other expression.
  delete parent[field].type;
  program.source = json(source);
  return digest(json(copy));
}

export function miniAppAuthoringHandler(packet, { compiler, check, resolveDefinition, validatePlan, target, base, snapshot, isolationDigest, hostId }) {
  let retry;
  return {
    invalidOfferCode: 'SHARED_OFFER_INVALID',
    retainOfferDiagnostic: target?.startsWith('PERSONAL:') === true,
    async run(_host, args, { signal }) {
      const candidate = packet.parseCandidate(args);
      try {
        if (!candidate) throw new PreparationError('INVALID_CANDIDATE', '/candidate');
        if (retry && repairIdentity(candidate, retry.slot) !== retry.identity)
          throw new PreparationError('REPAIR_CHANGED_CANDIDATE', '/programs');
        const { programs, agreement, cases } = candidate;
        const prepared = await preparePublishedMiniApp(candidate, { compiler, resolveDefinition, validatePlan, signal, check, useHostRegistry: !!hostId });
        const proposal = { kind: PREPARED_MINI_APP, target, base, snapshot: snapshot(), isolationDigest,
           ...(hostId && { hostId }),
          source: { parameters: { kind: PREPARED_MINI_APP }, programs, agreement, cases },
          artifacts: Object.fromEntries(Object.entries(prepared.artifacts).map(([hook, bytes]) => [hook, Buffer.from(bytes).toString('utf8')])),
          bundleDigest: prepared.bundleDigest };
        if (Buffer.byteLength(json(proposal)) > 65536) throw new PreparationError('CANDIDATE_TOO_LARGE', '/candidate');
        return { event: { result: { saved: false }, terminal: {
          status: 'AWAITING_USER', proposal, message: 'Review the proposed behavior and expected examples before confirming.',
        } } };
      } catch (cause) {
        if (!(cause instanceof PreparationError)) throw cause;
        const slot = !retry && cause.repair;
        if (slot) {
          const identity = repairIdentity(candidate, slot);
          if (identity) retry = { slot, identity };
        }
        const path = slot ? `/programs/${slot.index}/source/${slot.path.join('/')}` : cause.path;
        const annotation = slot?.expectedType === 'String' ? 'Remove the type annotation.' : `Use the declared type ${slot?.expectedType}.`;
        throw Object.assign(new AuthoringError('INVALID_TOOL_ARGUMENTS'), {
          diagnostics: [{ code: cause.code, path }],
          repairHint: slot && `The literal at ${path} requires ${slot.expectedType}. ${annotation} Keep its value, all other source, cases and scope unchanged.`,
          stopRepair: !slot || !retry,
        });
      }
    },
  };
}
