import { taskDueAt } from './data.mjs';
import { json } from './extension-catalog.mjs';
import { normalizeTaskTag, normalizeWorkflowTitle } from './task-workflow-values.mjs';

export const scenarioFields = ['tag', 'priority', 'title', 'sourceDueAt', 'openTitle'];
const priorities = ['normal', 'low', 'high'];
const eventTime = '2026-06-01T12:00:00.000Z';
const exampleDue = '2026-06-02T12:00:00.000Z';
const caseLimit = 24;

const axisKey = ({ field, value }) => json([field, ['tag', 'openTitle'].includes(field) ? value : null]);
const holds = (fact, value) => (['tag', 'openTitle'].includes(fact.field) ? value : value === fact.value) === fact.matches;
function nameFact({ field, value }) {
  if (field === 'tag') return `the completed task has the tag “${value}”`;
  if (field === 'openTitle') return `“${value}” is already open in the same project`;
  if (field === 'sourceDueAt') return value === null ? 'the completed task has no due date' : 'the completed task has the specified due date';
  if (field === 'priority') return `the completed task has ${value} priority`;
  return `the completed task is titled “${value}”`;
}

function valid({ field, value }) {
  try {
    if (field === 'tag') return normalizeTaskTag(value) === value;
    if (field === 'title' || field === 'openTitle') return normalizeWorkflowTitle(value) === value;
    if (field === 'priority') return priorities.includes(value);
    return field === 'sourceDueAt' && (value === null || taskDueAt(value) === value);
  } catch { return false; }
}

export function materializePersonalCompletion({ situations }, rule, projectId, previous) {
  const limit = message => ({ message: `${message} No proposal was made and no draft was saved.` });
  const { capability, fields } = rule.action ?? {};
  if (rule.coverage !== 'complete' || rule.ownedProjects || capability !== 'tasks.create'
      || fields.projectId?.kind !== 'taskField' || fields.parentTaskId || fields.assigneeId)
    return limit('Daymark can build these examples only for one unlinked follow-up in the completed task’s Personal project.');
  if (!projectId) return limit('Daymark needs an available Personal project to set up these examples.');
  if (!situations.length || situations.length > caseLimit || situations.some(s => s.facts.length > caseLimit))
    return limit('Daymark cannot set up that many situations in one check.');

  const byKey = new Map();
  function add(fact) {
    if (!valid(fact)) return false;
    const key = axisKey(fact);
    if (!byKey.has(key)) byKey.set(key, { ...fact, key, named: new Set() });
    byKey.get(key).named.add(fact.value);
    return true;
  }
  // Outcome labels come only from these situations, including facts omitted by the candidate.
  for (const situation of situations) {
    if (situation.expect && (situation.expect.linked || situation.expect.assigneeId !== null))
      return limit('Daymark can build these examples only for an unlinked, unassigned Personal follow-up.');
    for (const fact of situation.facts) if (!add(fact))
      return limit('Daymark could not set up one of the stated facts as a valid task value.');
  }
  for (const { field, taskId, projectId, title, value } of [...rule.conditions, ...(previous?.rule.conditions ?? [])]) {
    const fact = field === 'openMatch' || field === 'noOpenMatch' ? { field: 'openTitle', value: title }
      : field === 'duePresence' || field === 'dueAbsent' ? { field: 'sourceDueAt', value: null } : { field, value };
    if (taskId || projectId || !add(fact))
      return limit('Daymark cannot set up one of the rule’s checked facts in a same-project Personal completion example.');
  }
  const axes = [...byKey.values()];
  if (axes.length >= caseLimit) return limit('Daymark reached the example limit while looking for one-fact comparisons.');
  const complement = named => {
    let n = 0, sample = 'Completed example task';
    while (named.has(sample)) sample = `Completed example task ${++n}`;
    return sample;
  };
  for (const axis of axes) {
    const { field, named } = axis;
    if (field === 'tag' || field === 'openTitle') axis.values = [false, true];
    if (field === 'priority') axis.values = [...named, ...priorities.filter(p => !named.has(p)).slice(0, 1)];
    if (field === 'title') axis.values = [...named, complement(named)];
    if (field === 'sourceDueAt') axis.values = [...new Set([null, ...named, complementInstant(named)])];
  }
  function complementInstant(named) {
    let n = Date.parse(exampleDue);
    while (named.has(new Date(n).toISOString())) n++;
    return new Date(n).toISOString();
  }
  const situates = situations.map(s => ({ ...s, byAxis: Map.groupBy(s.facts, axisKey) }));
  const matches = (s, axis, value) => {
    const facts = s.byAxis.get(axis.key);
    return facts ? facts.every(fact => holds(fact, value)) : s.irrelevant.includes(axis.field);
  };
  const matchingSituations = setup => situates.filter(s => axes.every((axis, i) => matches(s, axis, setup[i])));
  const agreed = labels => labels.length > 0 && labels.every(expect => json(expect) === json(labels[0]));
  const question = (setup, context = '') => {
    const facts = axes.map((axis, i) => {
      const value = setup[i];
      if (axis.field === 'sourceDueAt') return value === null ? 'the completed task has no due date' : 'the completed task has a due date';
      if (axis.field === 'tag' && !value) return `the completed task lacks the tag “${axis.value}”`;
      if (axis.field === 'openTitle' && !value) return `“${axis.value}” is not open in the same project`;
      return nameFact({ ...axis, value: typeof value === 'boolean' ? axis.value : value });
    });
    return { message: `${context}When ${facts.join('; ') || 'a task is completed'}, should Daymark create the follow-up or leave the project unchanged?` };
  };

  const setups = new Map();
  const include = setup => setups.set(json(setup), setup);
  if (axes.length <= 3) {
    let rows = [[]];
    for (const { values } of axes) {
      if (rows.length * values.length > caseLimit) return limit('Daymark could not cover all combinations within the example limit.');
      rows = rows.flatMap(row => values.map(value => [...row, value]));
    }
    rows.forEach(include);
  }
  for (const situation of situates) {
    const choices = axes.map(axis => axis.values.filter(value => matches(situation, axis, value)));
    if (choices.some(values => !values.length)) {
      if (axes.some(axis => !situation.byAxis.has(axis.key) && !situation.irrelevant.includes(axis.field)))
        continue; // The generated setups below expose any missing business decisions.
      return limit('One of the situations cannot occur with the task facts supplied.');
    }
    if (axes.length <= 3) continue;
    const base = choices.map(values => values[0]);
    include(base);
    for (const [i, axis] of axes.entries()) for (const value of axis.values) {
      include(base.map((current, index) => index === i ? value : current));
      if (setups.size > caseLimit) return limit('Daymark reached the example limit while looking for one-fact comparisons.');
    }
  }
  const rows = [], covered = new Set();
  for (const setup of setups.values()) {
    const matching = matchingSituations(setup), labels = matching.map(situation => situation.expect);
    if (!agreed(labels)) return question(setup);
    for (const situation of matching) covered.add(situation);
    const row = { id: `example-${rows.length + 1}`, projectId, title: 'Completed example task', priority: 'normal',
      occurredAt: eventTime, sourceDueAt: null, tags: [], openTitles: [], expect: labels[0] };
    for (const [i, { field, value }] of axes.entries()) {
      if (field === 'tag' || field === 'openTitle') {
        if (setup[i]) row[field === 'tag' ? 'tags' : 'openTitles'].push(value);
      } else row[field] = setup[i];
    }
    row.tags.sort();
    row.openTitles.sort();
    rows.push(row);
  }
  if (covered.size !== situates.length) {
    const missing = situates.find(situation => !covered.has(situation));
    const omitted = axes.filter(axis => !missing.byAxis.has(axis.key) && !missing.irrelevant.includes(axis.field));
    // Incomplete situations can inform a question, never supply an expected result.
    const compatible = [...setups.values()].filter(setup => axes.every((axis, i) =>
      missing.byAxis.get(axis.key)?.every(fact => holds(fact, setup[i])) ?? true));
    const conflict = compatible.find(setup => matchingSituations(setup).some(situation =>
      json(situation.expect) !== json(missing.expect)));
    const fields = [...new Set(omitted.map(({ field }) => ({
      tag: 'tag', priority: 'priority', title: 'title', sourceDueAt: 'due date', openTitle: 'open tasks in the project',
    })[field]))].join(', ');
    if (conflict) {
      const detail = missing.expect ? 'expects a different result' : 'expects no follow-up where another calls for one';
      return question(conflict, `One situation leaves ${fields} open and ${detail}. `);
    }
    if (compatible.length) return question(compatible[0], `One situation leaves ${fields} open. `);
    return limit('Daymark could not find a feasible example for every situation within the example limit.');
  }

  const identity = ({ id, expect, ...facts }) => json(facts);
  let comparison;
  if (previous) {
    const included = new Map(rows.map((row, i) => [identity(row), i + 1]));
    let changed, unchanged;
    for (const row of previous.cases) {
      if (row.projectId !== projectId || (axes.some(axis => axis.field === 'sourceDueAt') && !Object.hasOwn(row, 'sourceDueAt'))) continue;
      const setup = axes.map(({ field, value }) => field === 'tag' ? row.tags.includes(value)
        : field === 'openTitle' ? row.openTitles.includes(value) : row[field]);
      const labels = matchingSituations(setup).map(situation => situation.expect);
      if (!agreed(labels)) continue;
      const key = identity(row);
      let number = included.get(key);
      if (!number) {
        if (rows.length >= caseLimit) return limit('Daymark reached the example limit while comparing the earlier rule.');
        number = rows.length + 1;
        rows.push({ ...row, expect: labels[0], id: `example-${number}` });
        included.set(key, number);
      }
      if (json(row.expect) === json(labels[0])) unchanged ??= { number, expect: labels[0] };
      else changed ??= { number, before: row.expect, after: labels[0] };
    }
    if (!changed || !unchanged)
      return { message: 'For this revision, which completed task should get a different result, and which should still get the same result?' };
    const summary = expect => expect ? `create “${expect.title}”` : 'create nothing';
    comparison = changed.before && changed.after && changed.before.title === changed.after.title
      ? `The follow-up changes in example ${changed.number}. Open Expected examples to see the new task details.`
      : `Example ${changed.number} changes from ${summary(changed.before)} to ${summary(changed.after)}.`;
    comparison += ` Example ${unchanged.number} still expects Daymark to ${summary(unchanged.expect)}.`;
  }
  return { rows, comparison };
}
