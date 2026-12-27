import { useState, type ReactNode } from "react";
import StudioComposer from "./StudioComposer";
import { DecisionButton, RuleChangeList, RuleSummary } from "./rules";
import { ruleChanges, type RuleFacts } from "./rule-changes";

export type StudioAction = "send" | "confirm" | "check" | "approve" | "activate" | "disable";
export type StudioSource = {
  review: { rules: RuleFacts[]; gaps: { rule: string; what: string; checked: boolean }[]; examples?: unknown[] };
  cases: unknown[];
  agreement: unknown;
};
export type StudioState = {
  version: number;
  messages: { role: string; text: string }[];
  proposal?: { source: StudioSource };
  draft?: { revisionId: string; source: StudioSource; bundleDigest?: string; evidence?: { id: string; passed: boolean; eligible?: boolean; status?: string; cases: { rows: unknown; invocations: unknown }[] }; approved?: boolean };
  active?: StudioState["draft"] | null;
};

function Exact({ value }: { value: unknown }) {
  return <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(value, null, 2)}</pre>;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => value === null || value === undefined ? "none"
  : Array.isArray(value) ? value.length ? value.map(text).join(", ") : "none"
  : record(value) ? Object.entries(value).map(([key, item]) => `${key}: ${text(item)}`).join("; ") || "none" : String(value);

function Facts({ value }: { value: unknown }) {
  if (!record(value)) return <p>{text(value)}</p>;
  return <dl>{Object.entries(value).map(([key, item]) => <div key={key}><dt>{key}</dt><dd>{text(item)}</dd></div>)}</dl>;
}

function Examples({ cases, evidence }: { cases: unknown[]; evidence?: NonNullable<StudioState["draft"]>["evidence"] }) {
  return <section aria-label="Examples"><h4>Examples</h4>
    {cases.map((value, index) => {
      const example = record(value) ? value : {};
      const observed = evidence?.cases[index];
      const rows = list(observed?.rows);
      return <section key={index} aria-label={`Example ${index + 1}`}>
        <h5>Example {index + 1}{typeof example.id === "string" && ` · ${example.id}`}</h5>
        {list(example.actions).map((item, at) => {
          const action = record(item) ? item : {};
          const expected = list(example.expected).find(row => record(row) && row.step === action.id);
          const seen = rows.find(row => record(row) && row.step === action.id);
          const expectedFacts = record(expected) ? expected.facts : action.facts;
          return <section key={at}>
            <p><strong>{text(action.operation ?? action.id ?? `Step ${at + 1}`)}</strong></p>
            {action.args !== undefined && <><p>Inputs</p><Facts value={action.args} /></>}
            <p>Expected</p>{expectedFacts === undefined ? <p>Not provided.</p> : <Facts value={expectedFacts} />}
            {evidence && <><p>Observed</p>{record(seen) && seen.state === "KNOWN" && seen.facts !== undefined
              ? <Facts value={seen.facts} /> : <p>Could not verify this step.</p>}</>}
          </section>;
        })}
        {observed && <details><summary>Exact observed rows and invocations</summary><Exact value={observed} /></details>}
        <details><summary>Exact example values</summary><Exact value={value} /></details>
      </section>;
    })}
  </section>;
}

function Source({ source, previous, previousId, evidence, inUse = false }: { source: StudioSource; previous?: StudioSource; previousId?: string; evidence?: NonNullable<StudioState["draft"]>["evidence"]; inUse?: boolean }) {
  const before = previous?.review.rules, after = source.review.rules;
  // Compare rule descriptions, not host-specific compiled program storage.
  const programs = (rules: RuleFacts[]) => rules.map(rule => ({ entrypoint: rule.entrypoint, source: JSON.stringify(rule) }));
  const changes = before && ruleChanges({ rules: before, programs: programs(before) }, { rules: after, programs: programs(after) });
  return <>
    {changes && before && <RuleChangeList changes={changes} before={before} after={after} version={previousId ?? "saved"} inUse={inUse} />}
    <h4>What it does</h4><RuleSummary rules={after} />
    {!!source.review.gaps.length && <section aria-label="Not tested by the examples"><h4>Example coverage</h4><ul>
      {source.review.gaps.map((gap, index) => <li key={index}>{gap.rule}: {gap.what}{!gap.checked && " (coverage could not be determined)"}</li>)}
    </ul></section>}
    <h4>Agreed behavior</h4><Facts value={source.agreement} />
    {evidence && <p role="status">Check {evidence.passed ? "passed" : evidence.status === "CHECK_INCONCLUSIVE" ? "inconclusive" : "failed"} · Evidence {evidence.id}</p>}
    {evidence?.passed && evidence.eligible === false && <p>Approval requires examples that run every hook.</p>}
    <Examples cases={source.cases} evidence={evidence} />
    {!!source.review.examples?.length && <details><summary>Changed example details</summary><Exact value={source.review.examples} /></details>}
  </>;
}

export function Studio({ state, pending, error, act, title = "Customization Studio", composerLabel = "Message to assistant", hint }: {
  state: StudioState; pending: boolean; error?: string; act: (action: StudioAction, text?: string) => Promise<boolean>;
  title?: string; composerLabel?: string; hint?: ReactNode;
}) {
  const [text, setText] = useState("");
  const { proposal, draft, active } = state;
  return <section className="read-studio shared-completion-studio" aria-label="Customization Studio">
    <h1>{title}</h1>
    <p>Version {state.version}</p>
    {pending && <p role="status">Working…</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-label="Conversation">
      {state.messages.map((message, index) => <p key={index}><strong>{message.role}:</strong> {message.text}</p>)}
      {hint}
      <StudioComposer label={composerLabel} text={text} change={setText} canSend={!pending && !!text.trim()}
        submit={event => {
          event.preventDefault();
          if (!pending && text.trim()) {
            const sent = text;
            void act("send", sent).then(ok => { if (ok) setText(current => current === sent ? "" : current); });
          }
        }} />
    </section>
    {proposal && <section aria-label="Current proposal"><h2>Proposed rule</h2><p>Not saved</p>
      <DecisionButton disabled={pending} onClick={() => act("confirm")}>Confirm</DecisionButton>
      <Source source={proposal.source} previous={draft?.source ?? active?.source} previousId={draft?.revisionId ?? active?.revisionId}
        inUse={!draft || active?.revisionId === draft.revisionId} />
    </section>}
    {draft && <section aria-label="Saved draft"><h2>Saved draft</h2><p>Revision {draft.revisionId} · {draft.approved ? "Approved" : "Not approved"}</p>
      <DecisionButton disabled={pending} onClick={() => act("check")}>Check examples</DecisionButton>{" "}
      <DecisionButton disabled={pending || !draft.evidence?.passed || draft.evidence.eligible === false || !!draft.approved} onClick={() => act("approve")}>Approve this draft</DecisionButton>{" "}
      <DecisionButton disabled={pending || !draft.approved} onClick={() => act("activate")}>Activate</DecisionButton>
      <Source source={draft.source} previous={active?.revisionId !== draft.revisionId ? active?.source : undefined} previousId={active?.revisionId} evidence={draft.evidence} inUse />
    </section>}
    {active && <section aria-label="Active rule"><h2>Active rule</h2><p>Revision {active.revisionId}</p>
      <DecisionButton disabled={pending} onClick={() => act("disable")}>Disable</DecisionButton>
      <Source source={active.source} evidence={active.evidence} />
    </section>}
  </section>;
}

export default Studio;
