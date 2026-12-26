import assert from 'node:assert/strict';
import test from 'node:test';
import { differingWords, ruleChanges } from '../src/web/rule-changes.ts';

const create = (title, when = 'always', more = []) => ({ does: 'Create a task', when, values: [{ label: 'title', value: `“${title}”` }, ...more] });
// The source stands for the exact program, so by default it changes whenever the rule does.
const version = (rules, sources = {}) => ({ rules, programs: rules.map(rule => ({ entrypoint: rule.entrypoint, source: sources[rule.entrypoint] ?? JSON.stringify(rule) })) });
const added = (...actions) => ({ entrypoint: 'TaskCreated', event: 'After a task is saved', actions });
const stops = (when, message = '“Finish first.”') => ({ entrypoint: 'TaskBeforeComplete', event: 'Before a task is completed', actions: [], refuses: { when, shows: [{ label: 'message', value: message }] } });
const event = 'After a task is saved';

test('a changed condition and a changed, new or removed value are each one line', () => {
  const [client, soon] = ['it is tagged client', 'it is tagged due-soon'];
  assert.deepEqual(ruleChanges(version([added(create('Note', { any: [client, soon] }))]), version([added(create('Note', { all: [client, soon] }))])),
    [{ event, label: 'Create a task', part: 'Create a task', field: 'when it applies', before: `when ${client} or ${soon}`, after: `when ${client} and ${soon}` }]);
  const leo = [{ label: 'assigned to', value: 'Leo' }];
  assert.deepEqual(ruleChanges(version([added(create('Note'))]), version([added(create('Check', 'always', leo))])),
    [{ event, label: 'Create a task, title', part: 'Create a task', field: 'title', before: '“Note”', after: '“Check”' },
      { event, label: 'Create a task, assigned to', part: 'Create a task', field: 'assigned to', before: undefined, after: 'Leo' }]);
  assert.deepEqual(ruleChanges(version([added(create('Note', 'always', leo))]), version([added(create('Note'))])),
    [{ event, label: 'Create a task, assigned to', part: 'Create a task', field: 'assigned to', before: 'Leo', after: undefined }]);
});

test('a new action does not make the ones after it look changed', () => {
  assert.deepEqual(ruleChanges(version([added(create('Second'))]), version([added(create('First'), create('Second'))])),
    [{ event, label: 'Create a task', part: 'Create a task', after: 'every time, title “First”', whole: true }]);
  assert.deepEqual(ruleChanges(version([added(create('First'), create('Second'))]), version([added(create('Second'))])),
    [{ event, label: 'Create a task', part: 'Create a task', before: 'every time, title “First”', whole: true }]);
});

test('a rule that was added, removed or changed in what it stops is listed', () => {
  const before = version([added(create('Note'))]), after = version([added(create('Note')), stops('the linked task is open')]);
  const whole = { event: 'Before a task is completed', label: 'Stops the action', part: 'Stops the action', whole: true };
  assert.deepEqual(ruleChanges(before, after), [{ ...whole, after: 'when the linked task is open, message “Finish first.”' }]);
  assert.deepEqual(ruleChanges(after, before), [{ ...whole, before: 'when the linked task is open, message “Finish first.”' }]);
  assert.deepEqual(ruleChanges(version([stops('a')]), version([stops('a', '“Wait.”')])),
    [{ event: whole.event, label: 'Stops the action, message', part: 'Stops the action', field: 'message', before: '“Finish first.”', after: '“Wait.”' }]);
  const handled = { ...added(create('Note')), handled: [{ does: 'Create a task', code: 'LIMIT' }] };
  assert.deepEqual(ruleChanges(before, version([handled])), [{ event, label: 'Stops there', part: 'Stops there', after: 'when “Create a task” is rejected (LIMIT)', whole: true }]);
});

test('the same program is not a change when only a name in its description changed', () => {
  const sources = { TaskCreated: 'same' }, to = name => [added(create('Note', 'always', [{ label: 'assigned to', value: name }]))];
  assert.deepEqual(ruleChanges(version(to('Leo'), sources), version(to('Leonard'), sources)), []);
  assert.equal(ruleChanges(version(to('Leo')), version(to('Leonard'))).length, 1);
});

test('only the words that differ are marked, and the text is never altered', () => {
  assert.deepEqual(differingWords('when a or b', 'when a and b'), [['when a', 'or', 'b'], ['when a', 'and', 'b']]);
  assert.deepEqual(differingWords('when a', 'when a and a'), [['when a', '', ''], ['when a', 'and a', '']]);
  assert.deepEqual(differingWords('Leo', 'Sam'), [['', 'Leo', ''], ['', 'Sam', '']]);
  for (const [before, after] of [['a a b', 'a b'], ['x', 'x'], ['a b a', 'a a'], ['not set', 'Leo']])
    assert.deepEqual(differingWords(before, after).map(parts => parts.filter(Boolean).join(' ')), [before, after]);
});
