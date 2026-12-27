import { differingWords, when, type Labelled, type RuleChange, type RuleFacts } from "./rule-changes";
import type { ReactNode } from "react";

export function DecisionButton({ children, disabled, onClick }: { children: ReactNode; disabled?: boolean; onClick: () => void }) {
  return <button type="button" className="rs-primary" disabled={disabled} onClick={onClick}>{children}</button>;
}

const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);
function Values({ items }: { items: Labelled }) {
  return items.length ? <dl>{items.map(({ label, value }, index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> : null;
}

export function RuleLines({ rule }: { rule: RuleFacts }) {
  return <>
    {rule.refuses && (rule.refuses.when === "never" ? <p>Returns ALLOW if the decision completes.</p>
      : <><p>Returns DENY {when(rule.refuses.when)}.</p>{rule.refuses.when !== "always" && <p>Otherwise returns ALLOW if the decision completes.</p>}<Values items={rule.refuses.shows} /></>)}
    {rule.actions.map((action, index) => <div key={index}><p>{action.does} {when(action.when)}.</p><Values items={action.values} /></div>)}
  </>;
}

export function RuleSummary({ rules, title, renderRule = rule => <RuleLines rule={rule} /> }: { rules: RuleFacts[]; title?: string; renderRule?: (rule: RuleFacts) => ReactNode }) {
  const titled = rules.length === 1 && !!title?.startsWith(rules[0].event);
  return <>{rules.map(rule => <div key={rule.entrypoint} className="rule-summary">{!titled && <strong>{rule.event}</strong>}{renderRule(rule)}</div>)}</>;
}

export function RuleChangeList({ changes, before, after, version, inUse, formatValue = value => value ?? "not set", formatField = field => field }: {
  changes: RuleChange[]; before: RuleFacts[]; after: RuleFacts[]; version: number | string; inUse: boolean;
  formatValue?: (value: string | undefined, field: string | undefined) => string; formatField?: (field: string) => string;
}) {
  const parts = (event: string) => Math.max(...[before, after].map(items => items.filter(item => item.event === event).reduce((sum, item) => sum + item.actions.length + (item.refuses ? 1 : 0), 0)));
  return <section aria-label="What changes">
    <h4>What changes from version {version}</h4>
    {changes.length ? changes.map((change, index) => {
      const { before, after, whole, field, part } = change;
      const label = !field ? part : parts(change.event) > 1 ? `${part}: ${formatField(field)}` : sentence(formatField(field));
      const compared = differingWords(formatValue(before, field), formatValue(after, field));
      return <section key={index}><h5>{changes[index - 1]?.event !== change.event && change.event}</h5><p>{label}</p>
        {whole ? <p>{after === undefined ? `Removed. It was: ${before}.` : `Added: ${after}.`}</p> : <dl>{[inUse ? "In use" : "Saved", "Proposed"].map((name, at) => {
          const [start, middle, end] = compared[at];
          return <div key={name}><dt>{name}</dt><dd>{start}{start && middle && " "}{middle && <strong>{middle}</strong>}{(start || middle) && end && " "}{end}</dd></div>;
        })}</dl>}</section>;
    }) : <p>The rule reads the same as before.</p>}
  </section>;
}
