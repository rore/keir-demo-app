// A placeholder semantics document that describes everything in a catalog, for tests about something other than its content.
export function describeCatalog(entries) {
  const text = 'Synthetic fact.', every = field => entries.flatMap(entry => Object.entries(entry[field] ?? {}));
  return { format: 'keir-host-semantics/1', version: 1, compatibleWith: [], incompatibleWith: [], domains: entries.map(({ domain }) => ({ id: domain.id, version: domain.version })),
    events: Object.fromEntries(every('entrypoints').map(([id]) => [id, { when: text, startedBy: text, input: text, result: text }])),
    operations: Object.fromEntries(every('capabilities').map(([id, { effect }]) => [id, { does: text, appliesTo: text,
      ...(effect === 'WRITE' && { outcomes: { CONFIRMED: text, NONE: text, UNKNOWN: text } }) }])),
    relationships: [], limits: [] };
}
