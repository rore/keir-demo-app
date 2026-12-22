import { taskEffectObservationMatches, taskEffectExpected } from './task-effect-simulation.mjs';
import { decodeKeirScenario } from './keir-scenario.mjs';

// Project immutable synthetic proof, never task records or provider continuation text.
export function evidenceSummary(proof, originals, { presentation = true } = {}) {
  const reports = Array.isArray(proof?.reports) ? proof.reports : [];
  let truncated = reports.length > 8;
  const text = value => {
    if (typeof value !== 'string') return undefined;
    const points = Array.from(value); if (points.length > 128) truncated = true;
    return points.slice(0, 128).join('');
  };
  const fields = (value, names) => Object.fromEntries(names.filter(name => typeof value?.[name] === 'string').map(name => [name, text(value[name])]));
  const bounded = (value, project) => {
    if (!Array.isArray(value)) return null;
    if (value.length > 8) truncated = true;
    return value.slice(0, 8).map(project);
  };
  const task = (value, extra = []) => ({
    ...fields(value, ['id', 'title', 'projectId', 'projectName', 'status', 'priority', 'dueAt', ...extra]),
    ...(Array.isArray(value?.tags) && { tags: bounded(value.tags, text) }),
  });
  const changes = value => ({
    createdTasks: bounded(value?.createdTasks, value => task(value, ['notes'])),
    ...(Object.hasOwn(value ?? {}, 'updatedTasks') && { updatedTasks: bounded(value.updatedTasks, value => task(value, ['addTag'])) }),
  });
  const consumption = value => ({ ...fields(value, ['status', 'code']),
    ...(['ALLOWED', 'DENIED'].includes(value?.status) && value.result && { result: fields(value.result, ['decision', 'message']) }),
  });
  const scenario = value => {
    if (value?.proposal) return { proposal: {
      ...fields(value.proposal, ['projectId', 'priority']),
      ...(Array.isArray(value.proposal.tags) && { tags: bounded(value.proposal.tags, text) }),
      ...Object.fromEntries(['hasNotes', 'hasDueDate'].filter(name => typeof value.proposal[name] === 'boolean')
        .map(name => [name, value.proposal[name]])),
    } };
    const openMatches = bounded(value?.openMatches, match => ({
      ...fields(match, ['projectId', 'title']),
      ...(typeof match?.matches === 'boolean' && { matches: match.matches }),
    }));
    return {
      ...fields(value, ['occurredAt']),
      task: task(value?.task),
      ...(openMatches && { openMatches }),
    };
  };
  const examples = (Array.isArray(originals) ? originals : []).map(original => {
    try { return decodeKeirScenario(Buffer.from(original)); } catch { return null; }
  });
  const same = (left, right) => left === right || !!left && !!right && typeof left === 'object' && typeof right === 'object'
    && Array.isArray(left) === Array.isArray(right) && Object.keys(left).length === Object.keys(right).length
    && Object.keys(left).every(key => Object.hasOwn(right, key) && same(left[key], right[key]));
  const withoutProjectName = value => { const { projectName, ...facts } = value ?? {}; return facts; };
  const cases = reports.slice(0, 8).map(value => {
    const item = value ?? {}, report = item.report ?? {};
    const matches = examples.filter(example => typeof item.id === 'string' && item.id.length && example?.id === item.id);
    const example = matches.length === 1 ? matches[0] : null;
    const mismatches = Array.isArray(report.mismatches) ? report.mismatches : [];
    let independentExpected;
    try { if (example) independentExpected = taskEffectExpected(example); }
    catch { /* Unusable original expectations cannot verify a report. */ }
    const recordedExpected = item.expected && { ...item.expected, ...(Array.isArray(item.expected.createdTasks)
      && { createdTasks: item.expected.createdTasks.map(withoutProjectName) }) };
    const expectedMatches = !!independentExpected && same(independentExpected, recordedExpected);
    const associated = expectedMatches && reports.filter(row => row?.id === item.id).length === 1;
    const expected = expectedMatches ? item.expected : independentExpected ?? item.expected;
    const native = report.native, effect = report.observed?.effect, decision = report.consumption?.status;
    const guard = !!report.scenario?.proposal && (decision === 'BLOCKED'
      || native?.classification === 'COMPLETED' && (decision === 'ALLOWED' && report.consumption.result?.decision === 'ALLOW'
        || decision === 'DENIED' && report.consumption.result?.decision === 'DENY'));
    const observed = report.observed;
    const knownChanges = Array.isArray(observed?.createdTasks) && (observed.updatedTasks === undefined || Array.isArray(observed.updatedTasks));
    const observedCount = knownChanges ? observed.createdTasks.length + (observed.updatedTasks?.length ?? 0) : 0;
    const observedEffect = effect === 'CONFIRMED' && knownChanges && observedCount > 0
      || effect === 'NONE' && knownChanges && observedCount === 0
      || effect === 'UNKNOWN' && observed?.createdTasks === null && (observed.updatedTasks === undefined || observed.updatedTasks === null);
    const usable = associated && ['PASS', 'FAIL'].includes(report.status) && Array.isArray(report.mismatches)
      && mismatches.every(row => typeof row?.stage === 'string' && typeof row.code === 'string' && row.stage !== 'SETUP')
      && ['COMPLETED', 'FAILED', 'BUSINESS_REJECTION', 'LIMIT_EXCEEDED', 'UNCERTAIN'].includes(native?.classification)
      && (guard || report.consumption?.status === 'REPORTED') && (guard ? effect === undefined || effect === 'NONE' && observedEffect : observedEffect);
    // Owned project names decorate display reports; all recorded simulation facts remain strict.
    const observationReport = { ...report,
      observed: observed && { ...observed, createdTasks: Array.isArray(observed.createdTasks)
        ? observed.createdTasks.map(withoutProjectName) : observed.createdTasks },
      scenario: report.scenario?.task ? { ...report.scenario, task: withoutProjectName(report.scenario.task) } : report.scenario };
    const actualMatches = ['outcome', 'consumption', 'calls'].every(key => same(example?.expect?.[key],
      key === 'outcome' ? native : report[key])) && taskEffectObservationMatches(example, observationReport);
    const verification = !usable ? 'unchecked' : report.status === 'PASS' && !mismatches.length && actualMatches ? 'matched' : 'mismatched';
    const availability = native?.classification === 'UNCERTAIN' ? 'unknown'
      : decision === 'BLOCKED' || typeof native?.error?.code === 'string' ? 'unavailable'
        : native?.classification === 'COMPLETED' ? 'available' : 'unknown';
    const outcome = effect === 'UNKNOWN' ? 'uncertain' : verification === 'unchecked' ? 'unchecked'
      : verification === 'mismatched' ? 'mismatch' : decision === 'BLOCKED' ? 'handled-problem'
        : effect === 'CONFIRMED' ? 'changed' : native.classification === 'COMPLETED' ? 'unchanged' : 'handled-problem';
    if (mismatches.length > 8) truncated = true;
    return {
      id: text(item.id), ...((presentation || item.label !== item.id) && { label: text(item.label) }),
      status: text(report.status), ...((presentation || verification !== 'matched') && { verification }),
      ...(presentation && { availability, outcome }),
      ...(verification === 'matched' && guard && example?.given?.fixture === 'invalid-key'
        && decision === 'BLOCKED' && native?.classification === 'FAILED' && native?.error?.code === 'HOST_CONTEXT_INVALID'
        && { simulatedFailure: 'invalid-host-context' }),
      ...((presentation || typeof item.taskStatus === 'string') && { taskStatus: text(item.taskStatus) ?? null }),
      ...((presentation || typeof item.readFailure === 'string') && { readFailure: text(item.readFailure) ?? null }),
      expected: { ...fields(expected?.outcome ?? expected, ['classification', 'code']), consumption: consumption(expected?.consumption),
        ...(observed && changes(expected)) },
      actual: { native: { ...fields(native, ['classification', 'code']),
        ...(typeof native?.error?.code === 'string' && { error: fields(native.error, ['code']) }) }, consumption: consumption(report.consumption),
        ...(observed && { observed: { effect: text(effect), ...changes(observed) } }) },
      ...((observed || report.scenario?.proposal) && { scenario: scenario(report.scenario) }),
      mismatches: mismatches.slice(0, 8).map(item => ({ ...fields(item, ['stage', 'code']),
        ...(Number.isSafeInteger(item?.ordinal) && item.ordinal >= 0 ? { ordinal: item.ordinal } : {}) })),
    };
  });
  const counts = { verification: { matched: 0, mismatched: 0, unchecked: 0 },
    outcome: { changed: 0, unchanged: 0, 'handled-problem': 0, uncertain: 0, unchecked: 0, mismatch: 0 } };
  if (presentation) for (const item of cases) { counts.verification[item.verification]++; counts.outcome[item.outcome]++; }
  const totalCases = Math.max(examples.length, reports.length);
  return { ...(presentation && { statuses: cases.map(item => item.status) }), cases, totalCases, returnedCases: cases.length, ...(presentation && { counts }),
    truncated: truncated || totalCases > cases.length };
}
