// A placeholder semantics document that describes everything in a catalog, for tests about something other than its content.
export function describeCatalog(entries) {
  const text = 'Synthetic fact.', every = field => entries.flatMap(entry => Object.entries(entry[field] ?? {}));
  const type = value => value?.type ?? value;
  const words = (entry, id, fields) => Object.entries(fields ?? {}).map(([name, declared]) => [`${id}.${name}`, { label: name,
    ...(type(declared) === 'Boolean' && { values: { true: `${name} is true`, false: `${name} is false` } }) }]);
  const fields = Object.fromEntries(entries.flatMap(entry => [
    ...Object.entries(entry.entrypoints).flatMap(([id, event]) => [...words(entry, id, entry.types?.[event.input]?.fields),
      ...(event.consumer?.kind === 'DECISION' ? words(entry, id, entry.types?.[event.output]?.fields).filter(([name]) => name !== `${id}.decision`) : [])]),
    ...Object.entries(entry.capabilities ?? {}).flatMap(([id, operation]) => [...words(entry, id, entry.types?.[operation.result]?.fields),
      ...words(entry, id, Object.fromEntries(Object.entries(operation.parameters ?? {}).filter(([, item]) => item.binding === 'agent')))]),
  ]));
  return { format: 'keir-host-semantics/1', version: 1, compatibleWith: [], incompatibleWith: [], domains: entries.map(({ domain }) => ({ id: domain.id, version: domain.version })),
    events: Object.fromEntries(every('entrypoints').map(([id]) => [id, { label: id, failure: text, when: text, startedBy: text, input: text, result: text }])),
    operations: Object.fromEntries(every('capabilities').map(([id, { effect }]) => [id, { label: id, does: text, appliesTo: text,
      ...(effect === 'WRITE' && { outcomes: { CONFIRMED: text, NONE: text, UNKNOWN: text } }) }])),
    fields, relationships: [], limits: [] };
}
