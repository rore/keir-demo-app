import { AuthoringError } from './authoring-provider.mjs';
import { checkMiniApp, readPersonalMiniApp, readTeamMiniApp } from './mini-app-native-check.mjs';
import { compileInTurn, PREPARED_MINI_APP, PreparationError } from './mini-app-preparation.mjs';

const WORKERS = 3, LIMIT_MS = 60_000;

// Runs the examples of a proposal before anyone sees it. Nothing is saved, and Confirm runs the official check again.
// Then runs them on altered copies of the programs. A copy that changes no result shows a part that no example covers.
// Only a known result that contradicts an example shows that the example covers the altered part.
// Returns {failures} when an example gives another result, or {gaps}: `checked` is true when every example passed on the copy,
// and false when nobody can tell, such as when the copy did not compile, ran out of time or gave an unknown result.
export async function examineExamples({ programs, cases, artifacts }, altered, { target, actor, adapter, isolation, compiler, resolveDefinition, check, signal, limitMs = LIMIT_MS }) {
  const subject = target.slice(target.indexOf(':') + 1), hostId = adapter?.observeCase && adapter.id;
  const parameters = { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) };
  const run = async (programs, artifacts, scenario, altered) => {
    const source = { parameters, programs, cases, proofVersion: 2 };
    const bundle = target.startsWith('TEAM:') ? readTeamMiniApp(subject, source, artifacts, undefined, hostId ? adapter : undefined)
      : readPersonalMiniApp(subject, source, artifacts);
    return checkMiniApp({ ...bundle, cases: [scenario], altered }, actor, check, signal, adapter, isolation);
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
      // A mismatch can take precedence over an unknown row in the same case.
      const { status, row: step } = report.outcomes[0], { rows } = report.cases[0];
      if (status !== 'FAIL' || rows.some(row => row.state !== 'KNOWN'))
        throw new PreparationError('EXAMPLES_UNAVAILABLE', `/cases/${reports.length}`);
      failures.push({ id: scenario.id, step: scenario.actions[step].id, expected: scenario.expected[step].facts, observed: rows[step].facts });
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
    let unknown = false;
    for (const [at, scenario] of cases.entries()) {
      // An example in which this rule never ran cannot change.
      if (!reports[at].cases[0].invocations?.some(item => item.entrypoint === entrypoint)) continue;
      const { status } = (await run(copy, copied, scenario, true)).outcomes[0];
      if (status === 'FAIL') return true;
      if (status !== 'PASS') unknown = true;
    }
    return unknown ? null : false;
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
  return { gaps: altered.flatMap(({ kind, rule, what }, at) => results[at] === true ? [] : [{ kind, rule, what, checked: results[at] === false }]) };
}
