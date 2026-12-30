import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyProposal } from '@keir/authoring/verification';
import { checkMiniApp, readPersonalMiniApp, readTeamMiniApp, teamNestedProofVersion, usesSaveThenClearDue } from './mini-app-native-check.mjs';
import { PreparationError, PREPARED_MINI_APP } from './mini-app-preparation.mjs';
import { PERSONAL_REVIEW, PERSONAL_REVIEW_SAMPLE_PROJECT, PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT,
  preparePersonalReview } from './personal-review.mjs';

// Runs the examples of a proposal before anyone sees it. Nothing is saved, and Confirm runs the official check again.
// Core decides what the results prove. Daymark compiles the altered copies and runs each example in isolation.
export async function examineExamples(packet, prepared, altered, { target, actor, adapter, isolation, compiler, resolveDefinition, check, signal, exampleClock }) {
  const subject = target.slice(target.indexOf(':') + 1), hostId = adapter?.observeCase && adapter.id, { cases, view } = prepared;
  const parameters = { kind: PREPARED_MINI_APP, ...(hostId && { hostId }) };
  const verdict = await verifyProposal(packet, prepared, altered, {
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
  if (verdict.status === 'PASSED' && view?.entrypoint === PERSONAL_REVIEW && view.collection && prepared.params !== undefined) {
    const { programs, artifacts, preparation, params } = prepared;
    await checkCollectionExclusions(subject, { parameters, programs, cases, view, preparation, proofVersion: 2 },
      artifacts, params, check, signal);
  }
  return verdict;
}

// Prove an actual change in visibility on the original bytes. These reads are
// isolated from the saved examples, current settings and native task store.
async function checkCollectionExclusions(subject, source, artifacts, current, check, signal) {
  const visible = source.cases.flatMap(({ actions, expected }) => actions.flatMap(({ args }, index) => {
    const { collection: _metadata, ...input } = args;
    const { facts } = expected[index];
    return facts.visible ? [{ input, facts }] : [];
  }));
  const sample = visible.find(({ input }) => input.status === 'COMPLETED') ?? visible[0];
  if (!sample || visible.some(({ input }) => current.excludedProjects.includes(input.projectId)))
    throw new PreparationError('EXAMPLES_FAILED', '/cases');
  const project = sample.input.projectId;
  const other = visible.find(({ input }) => input.projectId !== project);
  const unrelated = project === PERSONAL_REVIEW_SAMPLE_PROJECT ? PERSONAL_REVIEW_SECOND_SAMPLE_PROJECT : PERSONAL_REVIEW_SAMPLE_PROJECT;
  const clock = { nowMs: () => Math.floor(performance.now()) };
  const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
  const hidden = { visible: false, sectionId: '', reason: '' };
  const probes = [
    { sample, excludedProjects: [], expected: sample.facts },
    { sample, excludedProjects: [project], expected: hidden },
    other ? { sample: other, excludedProjects: [project], expected: other.facts }
      : { sample, excludedProjects: [unrelated], expected: sample.facts },
  ];
  for (const { sample: { input }, excludedProjects, expected } of probes) {
    signal?.throwIfAborted();
    check();
    const params = { excludedProjects };
    const { bindings, configDigest } = readPersonalMiniApp(subject, { ...source, params }, artifacts);
    const { artifact, host } = bindings[PERSONAL_REVIEW];
    const invoke = preparePersonalReview(artifact, { model: host.dcmBytes, params, configDigest });
    const observed = await invoke(randomUUID(), input, deadline, signal).catch(() => undefined);
    signal?.throwIfAborted();
    check();
    if (!observed || clock.nowMs() >= deadline.expiresAtMs)
      throw new PreparationError('EXAMPLES_UNAVAILABLE', '/cases');
    if (!isDeepStrictEqual(observed, expected)) throw new PreparationError('EXAMPLES_FAILED', '/cases');
  }
}
