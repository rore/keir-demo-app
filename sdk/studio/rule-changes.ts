export type Phrase = string | { all: Phrase[] } | { any: Phrase[] };
export type Labelled = { label: string; value: string }[];
export type RuleFacts = { entrypoint: string; event: string; refuses?: { when: Phrase; shows: Labelled }; actions: { does: string; when: Phrase; values: Labelled }[] };
export type ComparedRules = { programs: { entrypoint: string; source: string }[]; rules: (RuleFacts & { handled?: { does: string; code: string }[] })[] };
export type RuleChange = { event: string; label: string; part: string; field?: string; before?: string; after?: string; whole?: boolean };

function phrase(value: Phrase, inner = false): string {
  if (typeof value === "string") return value;
  const text = "all" in value ? value.all.map(part => phrase(part, true)).join(" and ") : value.any.map(part => phrase(part, true)).join(" or ");
  return inner ? `(${text})` : text;
}
export const when = (value: Phrase) => value === "always" ? "every time" : value === "never" ? "never" : `when ${phrase(value)}`;

type Part = { label: string; when: Phrase; values: Labelled };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const whole = ({ when: condition, values }: Part) => [when(condition), ...values.map(({ label, value }) => `${label} ${value}`)].join(", ");
const partsOf = ({ refuses, actions, handled = [] }: ComparedRules["rules"][number], refusalLabel: string): Part[] => [
  ...(refuses && refuses.when !== "never" ? [{ label: refusalLabel, when: refuses.when, values: refuses.shows }] : []),
  ...actions.map(({ does, when: condition, values }) => ({ label: does, when: condition, values })),
  ...handled.map(({ does, code }) => ({ label: "Stops there", when: `“${does}” is rejected (${code})`, values: [] })),
];

function compareParts(event: string, before: Part[], after: Part[]): RuleChange[] {
  // Parts that did not change are set aside first, so a new action does not make the ones after it look changed.
  const left = [...before], open = after.filter(part => {
    const at = left.findIndex(item => same(item, part));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  const changes = open.flatMap((part): RuleChange[] => {
    const at = left.findIndex(item => item.label === part.label);
    if (at < 0) return [{ event, label: part.label, part: part.label, after: whole(part), whole: true }];
    const [was] = left.splice(at, 1), valueOf = (items: Labelled, label: string) => items.find(item => item.label === label)?.value;
    const labels = [...new Set([...was.values, ...part.values].map(({ label }) => label))].filter(label => valueOf(was.values, label) !== valueOf(part.values, label));
    return [...(same(was.when, part.when) ? [] : [{ event, label: part.label, part: part.label, field: "when it applies", before: when(was.when), after: when(part.when) }]),
      ...labels.map(label => ({ event, label: `${part.label}, ${label}`, part: part.label, field: label, before: valueOf(was.values, label), after: valueOf(part.values, label) }))];
  });
  return [...changes, ...left.map(part => ({ event, label: part.label, part: part.label, before: whole(part), whole: true }))];
}

// What two versions of a customization do differently, in the same words that describe each of them.
export function ruleChanges(before: ComparedRules, after: ComparedRules, refusalLabel = "Returns DENY"): RuleChange[] {
  const source = ({ programs }: ComparedRules, entrypoint: string) => programs.find(item => item.entrypoint === entrypoint)?.source;
  const events = [...new Set([...before.rules, ...after.rules].map(({ entrypoint }) => entrypoint))];
  return events.flatMap(entrypoint => {
    // A renamed host entity can change the description without changing the program.
    if (source(before, entrypoint) === source(after, entrypoint)) return [];
    const [was, now] = [before, after].map(({ rules }) => rules.find(item => item.entrypoint === entrypoint));
    return compareParts((now ?? was)!.event, was ? partsOf(was, refusalLabel) : [], now ? partsOf(now, refusalLabel) : []);
  });
}

// The words that differ, between the words both texts share at the start and at the end.
export function differingWords(before: string, after: string) {
  const [a, b] = [before, after].map(text => text.split(" "));
  let start = 0, end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [a, b].map(words => [words.slice(0, start), words.slice(start, words.length - end), words.slice(words.length - end)].map(part => part.join(" ")));
}
