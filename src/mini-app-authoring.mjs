import { isDeepStrictEqual } from 'node:util';
import { AuthoringError } from './authoring-provider.mjs';
import { compilerDiagnosticMessage, isCompilerDiagnosticCode } from './compiler.mjs';
import { digest, json } from './extension-catalog.mjs';
import { semanticsIdentity } from './host-semantics.mjs';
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

const caseProblems = {
  OPERATION_NOT_AVAILABLE: 'This action does not start any of the proposed programs.',
  TYPE_MISMATCH: 'The value does not match the declared case schema.',
  OPERATION_ARGUMENTS_INVALID: 'The action arguments are not valid for that operation, such as a time outside the declared UTC form.',
};

const shown = value => { const text = json(value); return text.length > 160 ? `${text.slice(0, 160)}…` : text; };
function failureHint(failures, replaceable) {
  const lines = failures.slice(0, 4).map(({ id, step, expected, observed }) => observed === null ? `- Example ${id}, action ${step}: the result could not be observed.`
    : `- Example ${id}, action ${step}: ${Object.keys(expected).filter(name => json(expected[name]) !== json(observed[name]))
      .map(name => `expected ${name} ${shown(expected[name])}, got ${shown(observed[name])}`).join('; ')}.`);
  const first = `The examples ran in isolation and gave other results than expected.\n${lines.join('\n')}\n`;
  if (replaceable) return `${first}These examples are unchanged from the saved version: ${failures.map(({ id }) => id).join(', ')}. For each one, decide from the person's request alone. If the request changes the result, replace only that example, under the same ID and in the same place, and send everything else unchanged. If the request does not change it, the program is wrong: correct the program and send every example unchanged. Do not change both.`;
  return `${first}If a program does not do what was agreed, correct that program and send everything else unchanged. Expected results stay as they are. If a program already does what was agreed, do not change it to fit: reply that the expected result was wrong.`;
}
const missing = { never: 'nothing shows this happening', always: 'nothing shows this not happening', condition: 'nothing shows what happens when only this is not met',
  value: 'nothing shows this value', handler: 'nothing shows this rejection' };
const gapHint = gaps => `The examples pass, but they do not show every part of the programs:\n${gaps.slice(0, 16)
  .map(({ kind, rule, what }) => `- ${rule}. ${what}: ${missing[kind]}.`).join('\n')}\nAdd examples after the existing ones to show these parts. Keep the existing examples, the programs and everything else unchanged. Leave out a part that the declared actions and facts cannot show.`;

const partOf = ({ kind, rule, what }) => json([kind, rule, what]);

export function miniAppAuthoringHandler(packet, { compiler, check, resolveDefinition, validatePlan, target, base, snapshot, isolation, isolationDigest, hostId, described, examine, names, saved }) {
  // One correction of a program or case, and one addition of examples.
  let retry, tested, corrected = false, extended = false;
  const refuse = (cause, path, hint, fallback) => Object.assign(new AuthoringError('INVALID_TOOL_ARGUMENTS'), {
    diagnostics: [{ code: cause.code, path }], repairHint: hint, stopRepair: !hint, ...(fallback !== undefined && { fallback }),
  });
  return {
    invalidOfferCode: 'SHARED_OFFER_INVALID',
    retainOfferDiagnostic: target?.startsWith('PERSONAL:') === true,
    async run(_host, args, { signal }) {
      const { candidate, problem } = packet.readCandidate(args, isolation);
      try {
        if (!candidate) throw Object.assign(new PreparationError('INVALID_CANDIDATE', problem.path), { expected: problem.expected });
        if (retry && !(retry.slot ? repairIdentity(candidate, retry.slot) === retry.identity : packet.correctsOnly(retry.path, retry.args, args) || retry.replace && packet.replacesOnly(retry.replace, retry.args, args)))
          throw new PreparationError('REPAIR_CHANGED_CANDIDATE', '/programs');
        const { programs, agreement, cases } = candidate;
        const { semantics, entries } = described(), hidden = packet.undescribedUse(programs, entries);
        if (hidden) throw new PreparationError('CAPABILITY_UNAVAILABLE', hidden);
        const prepared = await preparePublishedMiniApp(candidate, { compiler, resolveDefinition, validatePlan, signal, check, useHostRegistry: !!hostId });
        const artifacts = Object.fromEntries(Object.entries(prepared.artifacts).map(([hook, bytes]) => [hook, Buffer.from(bytes).toString('utf8')]));
        const labels = names?.(), review = packet.reviewPrograms(programs, entries, semantics, labels);
        if (review.problem) throw Object.assign(new PreparationError('REVIEW_UNAVAILABLE', review.problem.path), { expected: review.problem.expected });
        // Added examples cannot hide what the earlier ones already showed, so only the open parts of the same programs run again.
        const open = tested?.programs === json(programs) && new Set(tested.gaps.map(partOf));
        const altered = packet.alteredPrograms(programs, entries, semantics), named = packet.alteredPrograms(programs, entries, semantics, labels);
        const { failures, gaps } = await examine({ programs, cases, artifacts }, altered.filter(copy => !open || open.has(partOf(copy))), { signal });
        // The person sees names. The provider is sent only the identities it already has.
        const shown = new Map(altered.map((copy, index) => [partOf(copy), named[index]]));
        const earlier = saved?.() ?? [];
        if (failures) {
          // An example of the saved version can contradict what the person now asks for. Only such an example may get a new expected result.
          const replace = failures.map(({ id }) => id), carried = failures.every(({ observed }) => observed) && replace.every(id =>
            isDeepStrictEqual(cases.find(scenario => scenario.id === id), earlier.find(scenario => scenario.id === id)));
          throw Object.assign(new PreparationError('EXAMPLES_FAILED', '/programs'), { hint: failureHint(failures, carried), ...(carried && { replace }) });
        }
        const examples = packet.changedExamples(earlier, cases);
        const proposal = { kind: PREPARED_MINI_APP, target, base, snapshot: snapshot(), isolationDigest,
           ...(hostId && { hostId }),
          source: { parameters: { kind: PREPARED_MINI_APP }, programs, agreement, cases, review: { rules: review.rules, gaps: gaps.map(gap => ({ ...gap, rule: shown.get(partOf(gap)).rule, what: shown.get(partOf(gap)).what })), ...(examples.length && { examples }) },
            ...(semantics && { semantics: semanticsIdentity(semantics) }) },
          artifacts, bundleDigest: prepared.bundleDigest };
        if (Buffer.byteLength(json(proposal)) > 65536) throw new PreparationError('CANDIDATE_TOO_LARGE', '/candidate');
        const terminal = { status: 'AWAITING_USER', proposal, message: 'Review the proposed behavior and expected examples before confirming.' };
        // A refusal or an action that no example shows happening stops the proposal. Any other gap is shown to the person.
        const unproved = gaps.some(({ kind, checked }) => kind === 'never' && checked), unshown = gaps.filter(({ checked }) => checked);
        if (unshown.length && !extended && cases.length < 16) {
          extended = true;
          tested = { programs: json(programs), gaps };
          retry = { path: '/cases', args: structuredClone(args) };
          throw refuse({ code: 'EXAMPLES_INCOMPLETE' }, '/cases', gapHint(unshown), !unproved && terminal);
        }
        if (unproved) throw new PreparationError('EXAMPLES_INCOMPLETE', '/cases');
        return { event: { result: { saved: false }, terminal } };
      } catch (cause) {
        if (!(cause instanceof PreparationError)) throw cause;
        const slot = !corrected && cause.repair;
        const path = slot ? `/programs/${slot.index}/source/${slot.path.join('/')}` : cause.path;
        let hint;
        if (slot) {
          const identity = repairIdentity(candidate, slot);
          if (identity) {
            retry = { slot, identity };
            const annotation = slot.expectedType === 'String' ? 'Remove the type annotation.' : `Use the declared type ${slot.expectedType}.`;
            hint = `The literal at ${path} requires ${slot.expectedType}. ${annotation} Keep its value, all other source, cases and scope unchanged.`;
          }
        } else if (!corrected && cause.hint) {
          retry = { path, args: structuredClone(args), replace: cause.replace };
          hint = cause.hint;
        } else if (!corrected && (cause.expected || isCompilerDiagnosticCode(cause.code) && /^\/programs\/\d+\/source/.test(path)
              || caseProblems[cause.code] && /^\/cases\/\d+\/actions\//.test(path))
            && packet.correctsOnly(path, args, args)) {
          // The compiler, the review, the case declarations or the wire rejected one part. Only that program or case may change.
          retry = { path, args: structuredClone(args) };
          hint = `${cause.expected ? `${path} needs ${cause.expected}.` : path.startsWith('/cases/')
            ? `${path} was rejected: ${cause.code}. ${caseProblems[cause.code]}`
            : `The compiler rejected ${path}: ${cause.code}. ${compilerDiagnosticMessage(cause.code)}`} ${path.endsWith('/operation') ? 'Leave out only that case' : `Correct only that ${
            path.includes('/cases/') ? 'case and keep its expected results' : 'program and keep its entrypoint, model and agreed behavior'}`}. Send everything else unchanged.`;
        }
        if (hint) corrected = true;
        // A failing example also counts against an earlier proposal, so that one is no longer offered.
        throw refuse(cause, path, hint, cause.code === 'EXAMPLES_FAILED' ? false : undefined);
      }
    },
  };
}
