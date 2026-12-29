import { Fragment } from "react";
import { RuleSummary as SharedRuleSummary } from "@keir/authoring/studio/rules";
import { when, type Labelled, type RuleFacts } from "@keir/authoring/studio/rule-changes";
import { offerTime } from "./rule-description";

const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

function Values({ items }: { items: Labelled }) {
  const order = ["title", "project", "assigned to", "linked to", "due"], said = (value: string) => value.replace(/^\((.*)\)$/, "$1");
  const reads = ({ label, value }: Labelled[number]) => label === "title" ? `titled ${said(value).replace(/^(“[^”]*”) \+ the task’s title$/, "$1 followed by the original title").replace(/^the task’s title$/, "the same as the original")}`
    : label !== "project" ? `${label} ${said(value).replace("the time the task was added", "the task was added")}` : value === "the task’s project" ? "in the same project" : `in project ${value}`;
  const inline = items.every(({ label, value }) => order.includes(label) && value.length < 60);
  if (inline && items.length) return <p className="rule-with">{sentence([...items].sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label)).map(reads).join(", "))}.</p>;
  return items.length ? <dl>{items.map(({ label, value }) => <div key={label}><dt>{label === "message" ? "People see" : label}</dt><dd>{value.replace(/^\(([^()]*)\)$/, "$1")}</dd></div>)}</dl> : null;
}

export function RuleLines({ rule }: { rule: RuleFacts }) {
  return <>
    {rule.refuses && (rule.refuses.when === "never" ? <p>If the check completes, the action can continue.</p>
      : <><p>Stops the action {when(rule.refuses.when)}.</p><Values items={rule.refuses.shows} /></>)}
    {rule.actions.map((action, index) => {
      const name = action.values.find(({ label, value }) => label === "title" && value.startsWith("“"));
      const values = action.values.filter(item => item !== name).map(item => item.label === "due"
        ? { ...item, value: item.value.replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/g, offerTime) }
        : item);
      return <div key={index}><p>{action.does}{name && <> <strong>{name.value}</strong></>} {when(action.when)}.</p><Values items={values} /></div>;
    })}
  </>;
}

export function RuleReturns({ rule }: { rule: RuleFacts }) {
  return rule.returns && <dl>{rule.returns.map(({ label, value }) => <Fragment key={label}>
    <dt>{label}</dt><dd>{value}</dd>
  </Fragment>)}</dl>;
}

export function RuleSummary({ rules, title, showReturns }: { rules: RuleFacts[]; title?: string; showReturns?: boolean }) {
  return <SharedRuleSummary rules={rules} title={title} renderRule={rule => <>
    <RuleLines rule={rule} />{showReturns && <RuleReturns rule={rule} />}
  </>} />;
}
