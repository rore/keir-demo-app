import { AuthoringError } from './authoring-provider.mjs';
import { checkMiniApp, readPersonalMiniApp, readTeamMiniApp } from './mini-app-native-check.mjs';
import { compileBatchInTurn, PREPARED_MINI_APP } from './mini-app-preparation.mjs';

// Runs the examples of a proposal before anyone sees it. Nothing is saved, and Confirm runs the official check again.
// Core decides what the results prove. Daymark compiles the altered copies and runs each example in isolation.
export function examineExamples(packet, prepared, altered, { target, actor, adapter, isolation, compiler, resolveDefinition, check, signal }) {
  const subject = target.slice(target.indexOf(':') + 1), hostId = adapter?.observeCase && adapter.id, { cases } = prepared;
  const parameters = { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) };
  return packet.verifyExamples(prepared, altered, {
    async run({ programs, artifacts, scenario, altered }) {
      const source = { parameters, programs, cases, proofVersion: 2 };
      const bundle = target.startsWith('TEAM:') ? readTeamMiniApp(subject, source, artifacts, undefined, hostId ? adapter : undefined)
        : readPersonalMiniApp(subject, source, artifacts);
      const { cases: [{ rows, invocations }], outcomes: [outcome] } = await checkMiniApp({ ...bundle, cases: [scenario], altered }, actor, check, signal, adapter, isolation);
      return { outcome, rows, invocations };
    },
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
