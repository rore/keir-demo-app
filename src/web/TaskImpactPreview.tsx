import { useEffect, useRef, useState } from "react";

const titles = {
  CHANGE: "Will add a tag", UNCHANGED: "Already has the tag", EXCLUDED: "Doesn’t match",
  INVALID: "Cannot add the tag", FAILED: "Preview failed", UNPROCESSED: "Not checked",
};
type State = keyof typeof titles;
type Preview = {
  total: number;
  definitive: boolean;
  stopped?: "CANCELLED" | "EXPIRED";
  counts: Record<State, number>;
  rows: { id: string; title?: string; state: State; before?: string[]; after?: string[] }[];
};

export function TaskImpactPreview({ tasks, request }: {
  tasks: readonly { id: string; title: string; status: string; tags: string[]; priority: string; dueAt: string | null }[];
  request: (body: object, signal: AbortSignal) => Promise<Preview>;
}) {
  const [selected, select] = useState<string[]>([]);
  const [tag, setTag] = useState("");
  const [term, setTerm] = useState("");
  const [mode, setMode] = useState("WHOLE_WORD");
  const [checked, setChecked] = useState<{ snapshot: string; preview: Preview }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ controller: AbortController; snapshot: string } | null>(null);
  useEffect(() => () => pending.current?.controller.abort(), []);
  const available = new Map(tasks.map(task => [task.id, task]));
  const ids = selected.filter(id => available.has(id));
  const snapshot = JSON.stringify(ids.map(id => {
    const { title, status, tags, priority, dueAt } = available.get(id)!;
    return [id, title, status, tags, priority, dueAt];
  }));
  const preview = checked?.snapshot === snapshot ? checked.preview : undefined;
  useEffect(() => {
    if (pending.current && pending.current.snapshot !== snapshot) {
      pending.current.controller.abort();
      pending.current = null;
      setBusy(false);
    }
    if (checked && checked.snapshot !== snapshot) {
      setChecked(undefined);
      setError("The selected tasks changed. Preview them again.");
    }
  }, [checked, snapshot]);
  const reset = () => { setChecked(undefined); setError(""); };
  async function check() {
    if (pending.current) return;
    const operation = new AbortController();
    pending.current = { controller: operation, snapshot };
    setBusy(true);
    reset();
    try {
      const result = await request({ kind: "MANUAL", taskIds: ids, criteria: {
        tag, terms: term === "" ? [] : [term], mode, ignoreCase: true,
      } }, operation.signal);
      if (!operation.signal.aborted) setChecked({ snapshot, preview: result });
    } catch (failure) {
      if (!operation.signal.aborted) setError(failure instanceof Error ? failure.message : "The preview is unavailable.");
    } finally {
      if (pending.current?.controller === operation) { pending.current = null; setBusy(false); }
    }
  }
  return <details className="more-row">
    <summary>Preview adding a tag</summary>
    <form onSubmit={event => { event.preventDefault(); void check(); }}>
      <fieldset disabled={busy}>
        <legend>Select up to 100 tasks from this Personal project</legend>
        {tasks.map(({ id, title }) => <label key={id} className="personal-review-version">
          <input type="checkbox" checked={ids.includes(id)} disabled={ids.length >= 100 && !ids.includes(id)}
            onChange={event => { select(event.target.checked ? [...ids, id] : ids.filter(value => value !== id)); reset(); }} />
          {title}
        </label>)}
        <label>Tag to add <input value={tag} maxLength={32} required onChange={event => { setTag(event.target.value); reset(); }} /></label>
        <label>Filter titles by a term (optional) <input value={term} maxLength={256} onChange={event => { setTerm(event.target.value); reset(); }} /></label>
        <label>Match mode <select value={mode} onChange={event => { setMode(event.target.value); reset(); }}>
          <option value="WHOLE_WORD">Whole word</option><option value="SUBSTRING">Substring</option>
        </select></label>
      </fieldset>
      <button type="submit" className="primary" disabled={busy || !ids.length || !tag.trim()}>Preview tag changes</button>
      {busy && <button className="quiet-button" type="button" onClick={() => {
        pending.current?.controller.abort(); pending.current = null; setBusy(false); setError("Preview cancelled. No tasks changed.");
      }}>Cancel preview</button>}
    </form>
    {error && <p role="alert">{error}</p>}
    {preview && <section aria-label="Tag impact preview">
      <p role="status">{preview.stopped === "EXPIRED" ? "Preview expired." : preview.definitive ? "Preview complete." : "Preview incomplete."} No tasks changed.</p>
      <ul>{Object.entries(preview.counts).map(([state, count]) => <li key={state}>{titles[state as State]}: {count}</li>)}</ul>
      <ul>{preview.rows.map(({ id, title, state, before, after }) => <li key={id}>
        <strong>{title ?? available.get(id)?.title}</strong> · {titles[state]}
        {state === "CHANGE" && <p>{before?.join(", ") || "No tags"} → {after?.join(", ")}</p>}
      </li>)}</ul>
    </section>}
  </details>;
}
