const rows = bindings => Object.entries(bindings ?? {}).map(([name, value]) => ({ name, value }));

// Restates a complete candidate as the arguments a model sends for this exact tool.
export function candidateArgs(candidate, tool) {
  const { items } = tool.parameters.properties.candidate.properties.cases;
  const text = (schema, value) => schema.type === 'string' ? JSON.stringify(value) : value;
  const rowSchema = operation => items.properties.actions.items.anyOf
    .find(({ properties }) => properties.operation.enum.includes(operation))?.properties ?? { args: {}, facts: {} };
  return { candidate: { ...candidate,
    programs: candidate.programs.map(({ model, entrypoint, source }) => {
      const { domain, name, steps, return: result } = JSON.parse(source);
      return { model, entrypoint, domain: { id: domain.id, version: domain.version }, name, return: rows(result.record),
        steps: steps.map(({ id, call, args, when, onError, ...step }) => call === undefined ? { id, ...step } : {
          id, call, args: rows(args), when: when ?? null,
          onError: Object.entries(onError ?? {}).map(([code, { record }]) => ({ code, record: rows(record) })) }) };
    }),
    cases: candidate.cases.map(({ id, initial, actions, expected }) => ({ id, initial: text(items.properties.initial, initial),
      actions: actions.map((action, index) => {
        const schema = rowSchema(action.operation);
        return { ...action, args: text(schema.args, action.args), facts: text(schema.facts, expected[index].facts) };
      }) })),
  } };
}
// The scripted provider receives the tool in its native request shape.
export const requestTool = request => request.tools.find(({ name }) => name === 'prepare_candidate');
// The tool writes program text in one fixed form, so an expected program uses the same form.
export const programSource = ({ domain, entrypoint, name, steps, return: result }) => JSON.stringify({ language: 'keir/3',
  domain: { id: domain.id, version: domain.version, fingerprint: domain.fingerprint }, entrypoint, name,
  steps: steps.map(({ id, call, args, when, ...step }) => call === undefined ? { id, ...step }
    : { id, call, args, ...(when && { when }), ...step }), return: result });
