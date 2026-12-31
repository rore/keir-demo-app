import { useEffect, useRef, useState } from "react";

const titles = {
  CHANGE: "Will add a tag", UNCHANGED: "Already has the tag", EXCLUDED: "Doesn’t match",
  INVALID: "Cannot add the tag", FAILED: "Preview failed", UNPROCESSED: "Not checked",
};
type State = keyof typeof titles;
type Preview = {
  planId?: string;
  definitive: boolean;
  stopped?: "CANCELLED" | "EXPIRED";
  counts: Record<State, number>;
  rows: { id: string; title?: string; state: State; before?: string[]; after?: string[] }[];
};
type Run = {
  id: string;
  status: "READY" | "RUNNING" | "PAUSED" | "DONE";
  canReconcile: boolean;
  canDispatch: boolean;
  targets: { position: number; title?: string; before?: string[]; after?: string[];
    result: "CHANGED" | "CHANGED_WITH_ERROR" | "STALE" | "SKIPPED" | "UNKNOWN" | null }[];
};
const results = { CHANGED: "Tag added", CHANGED_WITH_ERROR: "Tag added; rule reported an error",
  STALE: "Task changed; preview it again", SKIPPED: "Skipped", UNKNOWN: "Check the original receipt" };

export function TaskImpactPreview({ tasks, request, refresh }: {
  tasks: readonly { id: string; title: string; status: string; tags: string[]; priority: string; dueAt: string | null }[];
  request: <T>(path: string, method: string, body?: object, signal?: AbortSignal) => Promise<T>;
  refresh: () => void;
}) {
  const [selected, select] = useState<string[]>([]);
  const [tag, setTag] = useState("");
  const [term, setTerm] = useState("");
  const [mode, setMode] = useState("WHOLE_WORD");
  const [checked, setChecked] = useState<{ snapshot: string; preview: Preview }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<Run>();
  const [runId, setRunId] = useState<string>();
  const [saved, setSaved] = useState<Pick<Run, "id" | "status">[]>([]);
  const [running, setRunning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [confirmUncertain, setConfirmUncertain] = useState(false);
  const readSequence = useRef(0);
  const pending = useRef<{ controller: AbortController; snapshot: string } | null>(null);
  const runBusy = useRef(false);
  useEffect(() => () => { pending.current?.controller.abort(); readSequence.current++; }, []);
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
      setConfirming(false);
      setError("The selected tasks changed. Preview them again.");
    }
  }, [checked, snapshot]);
  const reset = () => { setChecked(undefined); setConfirming(false); setError(""); };
  async function check() {
    if (pending.current) return;
    const operation = new AbortController();
    pending.current = { controller: operation, snapshot };
    setBusy(true);
    reset();
    try {
      const result = await request<Preview>("preview", "POST", { kind: "MANUAL", taskIds: ids, criteria: {
        tag, terms: term === "" ? [] : [term], mode, ignoreCase: true,
      } }, operation.signal);
      if (!operation.signal.aborted) setChecked({ snapshot, preview: result });
    } catch (failure) {
      if (!operation.signal.aborted) setError(failure instanceof Error ? failure.message : "The preview is unavailable.");
    } finally {
      if (pending.current?.controller === operation) { pending.current = null; setBusy(false); }
    }
  }
  async function readRun(id = runId) {
    const sequence = ++readSequence.current;
    if (id) setRunId(id);
    if (id !== run?.id) setRun(undefined);
    try {
      const { runs } = await request<{ runs: Pick<Run, "id" | "status">[] }>("runs", "GET");
      if (sequence !== readSequence.current) return;
      setSaved(runs);
      const selected = id ?? runs[0]?.id;
      if (selected) {
        setRunId(selected);
        const current = confirmUncertain
          ? await request<Run | { id: string; status: "NOT_ADMITTED" }>(`runs/${selected}/checkConfirmation`, "POST", {})
          : await request<Run>(`runs/${selected}`, "GET");
        if (sequence !== readSequence.current) return;
        setConfirmUncertain(false);
        if (current.status === "NOT_ADMITTED") {
          setRun(undefined); setRunId(undefined); setUncertain(false);
          setError("No run was started. Preview the tasks again.");
          return;
        }
        setRun(current);
        setUncertain(false);
        if (current.targets.some(({ result }) => result === "CHANGED" || result === "CHANGED_WITH_ERROR")) refresh();
      }
    } catch (failure) {
      if (sequence !== readSequence.current) return;
      setError("The saved run is unavailable. Check saved run before starting another.");
    }
  }
  async function act(id: string, action: "confirm" | "resume" | "cancel" | "reconcile") {
    const previousRun = run;
    readSequence.current++;
    setRunId(id);
    setError("");
    const dispatch = action === "confirm" || action === "resume";
    if (dispatch) {
      if (runBusy.current) return;
      runBusy.current = true;
      setRunning(true); setConfirming(false); setChecked(undefined);
    }
    if (action === "confirm") setRun(undefined);
    const sequence = readSequence.current;
    try {
      const current = await request<Run>(`runs/${id}/${action}`, "POST", {});
      if (sequence !== readSequence.current && !dispatch) return;
      setRun(current);
      setSaved(values => [{ id: current.id, status: current.status }, ...values.filter(item => item.id !== current.id)]);
      if (current.targets.some(({ result }) => result === "CHANGED" || result === "CHANGED_WITH_ERROR")) refresh();
    }
    catch (failure) {
      if ((failure as { code?: string }).code === "TAG_RUN_NOT_ADMITTED") {
        setRunId(previousRun?.id); setRun(previousRun); setUncertain(false);
        setError("No run was started. Preview the tasks again.");
      } else {
        setRun(undefined); setUncertain(true);
        if (action === "confirm") setConfirmUncertain(true);
        setError("The run could not be verified. Check saved run before trying another action.");
      }
    }
    finally { if (dispatch) { runBusy.current = false; setRunning(false); } }
  }
  return <details className="more-row" onToggle={event => {
    if (event.currentTarget.open && !runId) void readRun();
  }}>
    <summary>Preview adding a tag</summary>
    <form onSubmit={event => { event.preventDefault(); void check(); }}>
      <fieldset disabled={busy || running || uncertain}>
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
      <button type="submit" className="primary" disabled={busy || running || uncertain || !ids.length || !tag.trim()}>Preview tag changes</button>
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
      {preview.planId && !confirming && <button type="button" onClick={() => setConfirming(true)}>Apply once…</button>}
      {preview.planId && confirming && <div role="group" aria-label="Confirm exact tag changes">
        <p>Add this tag to {preview.counts.CHANGE === 1 ? "the task shown above" : `the ${preview.counts.CHANGE} tasks shown above`}? A changed task will be skipped.</p>
        <button type="button" onClick={() => void act(preview.planId!, "confirm")}>Confirm tag changes</button>
        <button type="button" onClick={() => setConfirming(false)}>Keep preview only</button>
      </div>}
    </section>}
    {runId && <section aria-label="Tag run">
      <p role="status">{running || run?.status === "RUNNING" ? "Applying reviewed tag changes…" : run?.status === "DONE" ? "Run finished."
        : run ? "Run paused. No further changes will start until you resume." : "Check the saved run."}</p>
      <button type="button" onClick={() => void readRun()}>Check saved run</button>
      {saved.length > 1 && saved.some(item => item.id === runId) && <label>Recent tag runs <select value={runId} disabled={running || uncertain}
        onChange={event => void readRun(event.target.value)}>
        {saved.map(({ id, status }, index) => <option key={id} value={id}>{index === 0 ? "Latest" : `Earlier ${index}`} · {status.toLowerCase()}</option>)}
      </select></label>}
      {(running || run?.id === runId && run.status === "RUNNING") && <button type="button" onClick={() => void act(runId, "cancel")}>Cancel remaining changes</button>}
      {!running && !uncertain && run?.id === runId && run.canReconcile && <button type="button" onClick={() => void act(run.id, "reconcile")}>Reconcile interrupted change</button>}
      {!running && !uncertain && run?.id === runId && run.canDispatch && run.status === "PAUSED" && !run.canReconcile &&
        <button type="button" onClick={() => void act(run.id, "resume")}>Resume remaining changes</button>}
      {run?.id === runId && <ol>{run.targets.map(({ position, title, result, before, after }) => <li key={position}>
        {title ?? "Task unavailable"} · {result ? results[result] : "Not yet applied"}
        {before && after && <p>Reviewed: {before.join(", ") || "No tags"} → {after.join(", ")}</p>}
      </li>)}</ol>}
    </section>}
  </details>;
}
