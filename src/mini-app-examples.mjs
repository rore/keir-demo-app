import { AuthoringError } from './authoring-provider.mjs';
import { checkMiniApp, readPersonalMiniApp, readTeamMiniApp } from './mini-app-native-check.mjs';
import { compileInTurn, PREPARED_MINI_APP, PreparationError } from './mini-app-preparation.mjs';

const WORKERS = 3, LIMIT_MS = 60_000;

// Runs the examples of a proposal before anyone sees it. Nothing is saved, and Confirm runs the official check again.
// Then runs them on altered copies of the programs. A copy that changes no result shows a part that no example covers.
// Returns {failures} when an example gives another result, or {gaps}: `checked` is false when a copy could not be run.
export async function examineExamples({ programs, cases, artifacts }, altered, { target, actor, adapter, isolation, compiler, resolveDefinition, check, signal, limitMs = LIMIT_MS }) {
  const subject = target.slice(target.indexOf(':') + 1), hostId = adapter?.observeCase && adapter.id;
  const parameters = { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) };
  const run = async (programs, artifacts, scenario) => {
    const source = { parameters, programs, cases, proofVersion: 2 };
    const bundle = target.startsWith('TEAM:') ? readTeamMiniApp(subject, source, artifacts, undefined, hostId ? adapter : undefined)
      : readPersonalMiniApp(subject, source, artifacts);
    return checkMiniApp({ ...bundle, cases: [scenario] }, actor, check, signal, adapter, isolation);
  };
  const stopped = error => signal?.aborted || error instanceof AuthoringError;
  const reports = [], failures = [];
  for (const scenario of cases) {
    let report;
    try { report = await run(programs, artifacts, scenario); }
    catch (error) {
      if (stopped(error)) throw error;
      throw new PreparationError('EXAMPLES_UNAVAILABLE', `/cases/${reports.length}`);
    }
    if (report.outcomes[0].status !== 'PASS') {
      const step = report.outcomes[0].row, row = report.cases[0].rows[step];
      failures.push({ id: scenario.id, step: scenario.actions[step]?.id, expected: scenario.expected[step]?.facts, observed: row?.state === 'KNOWN' ? row.facts : null });
    }
    reports.push(report);
  }
  if (failures.length) return { failures };
  const expires = performance.now() + limitMs, results = [];
  const examine = async ({ index, program }) => {
    const { entrypoint, model } = program;
    const definition = resolveDefinition(model, entrypoint);
    const { artifact } = await compileInTurn(compiler, Buffer.from(program.source), { definition, signal,
      ...(hostId && { resolveTrustedDefinition: pins => resolveDefinition(pins.modelRef.digest, pins.hook) }) });
    if (!artifact) return null;
    const copy = programs.map((item, at) => at === index ? program : item), copied = { ...artifacts, [entrypoint]: Buffer.from(artifact).toString('utf8') };
    for (const [at, scenario] of cases.entries()) {
      // An example in which this rule never ran cannot change.
      if (!reports[at].cases[0].invocations?.some(item => item.entrypoint === entrypoint)) continue;
      if ((await run(copy, copied, scenario)).outcomes[0].status !== 'PASS') return true;
    }
    return false;
  };
  const queue = altered.entries();
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (const [at, copy] of queue) {
      check();
      if (performance.now() >= expires) { results[at] = null; continue; }
      try { results[at] = await examine(copy); }
      catch (error) { if (stopped(error)) throw error; results[at] = null; }
    }
  }));
  // A condition or value that the language itself requires cannot be left out, so it needs no example.
  return { gaps: altered.flatMap(({ kind, rule, what }, at) => results[at] === false ? [{ kind, rule, what, checked: true }]
    : results[at] === null && ['never', 'always'].includes(kind) ? [{ kind, rule, what, checked: false }] : []) };
}
