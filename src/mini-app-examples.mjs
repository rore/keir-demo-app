import { verifyProposal } from '@keir/authoring/verification';
import { checkMiniApp, readPersonalMiniApp, readTeamMiniApp, teamNestedProofVersion, usesSaveThenClearDue } from './mini-app-native-check.mjs';
import { PREPARED_MINI_APP } from './mini-app-preparation.mjs';

// Runs the examples of a proposal before anyone sees it. Nothing is saved, and Confirm runs the official check again.
// Core decides what the results prove. Daymark compiles the altered copies and runs each example in isolation.
export function examineExamples(packet, prepared, altered, { target, actor, adapter, isolation, compiler, resolveDefinition, check, signal, exampleClock }) {
  const subject = target.slice(target.indexOf(':') + 1), hostId = adapter?.observeCase && adapter.id, { cases, view } = prepared;
  const parameters = { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) };
  return verifyProposal(packet, prepared, altered, {
    compiler, resolveDefinition, hostId, isolation, check, signal,
    async run({ programs, artifacts, scenario, altered, params, preparation }) {
      const nested = !hostId && target.startsWith('TEAM:') && (usesSaveThenClearDue(cases)
        || prepared.linkWitnesses?.some(({ writeStep }) => writeStep !== undefined));
      const source = { parameters, programs, cases, proofVersion: nested ? teamNestedProofVersion : 2,
        ...(view && { view }), ...((preparation || view) && { preparation: preparation ?? packet.manifestDigest }),
        ...(params !== undefined && { params }) };
      const bundle = target.startsWith('TEAM:') ? readTeamMiniApp(subject, source, artifacts, undefined, hostId ? adapter : undefined)
        : readPersonalMiniApp(subject, source, artifacts);
      const { cases: [{ rows, invocations }], outcomes: [outcome] } = await checkMiniApp({ ...bundle, cases: [scenario], altered, exampleClock }, actor, check, signal, adapter, isolation);
      return { outcome, rows, invocations };
    },
  });
}
