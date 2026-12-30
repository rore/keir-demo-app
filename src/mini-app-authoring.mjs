import { admissionModel as admit } from './extension-catalog.mjs';
import { PREPARED_MINI_APP as kind } from './mini-app-preparation.mjs';
import { miniAppAuthoringHandler as handler } from '@keir/authoring/mini-app-authoring';

export * from '@keir/authoring/mini-app-authoring';
export const miniAppAuthoringHandler = (packet, options) => handler(packet, { ...options, admit, kind });

const rows = bindings => Object.entries(bindings ?? {}).map(([name, value]) => ({ name, value }));

// Restate retained source in the current packet's wire format before running preparation.
export function candidateArgs(candidate, tool) {
  const { agreement, cases, programs: { items: programWire } } = tool.parameters.properties.candidate.properties;
  const items = cases.items.anyOf?.[0] ?? cases.items;
  const text = (schema, value) => schema.type === 'string' ? JSON.stringify(value) : value;
  const rowSchema = operation => items.properties.actions.items.anyOf
    .find(({ properties }) => properties.operation.enum.includes(operation))?.properties ?? { args: {}, facts: {} };
  return { candidate: { ...candidate,
    ...(candidate.programs.length === 1 && agreement.properties.dependencies
      && { agreement: { ...candidate.agreement, dependencies: [] } }),
    programs: candidate.programs.map(({ model, entrypoint, source }) => {
      const { domain, name, steps, params, return: result } = JSON.parse(source);
      return { model, entrypoint, domain: { id: domain.id, version: domain.version }, name, return: rows(result.record),
        ...(programWire.properties.params && { params: params ? { type: params.type, defaults: JSON.stringify(params.defaults) } : null }),
        steps: steps.map(({ id, call, args, when, onError, ...step }) => call === undefined ? { id, ...step } : {
          id, call, args: rows(args), when: when ?? null,
          onError: Object.entries(onError ?? {}).map(([code, { record }]) => ({ code, record: rows(record) })) }) };
    }),
    cases: candidate.cases.map(({ id, initial, actions, expected, collectionExpected }) => ({ id, initial: text(items.properties.initial, initial),
      ...(collectionExpected && { collectionExpected }),
      actions: actions.map((action, index) => {
        const schema = rowSchema(action.operation);
        return { ...action, args: text(schema.args, action.args), facts: text(schema.facts, expected[index].facts) };
      }) })),
  } };
}
