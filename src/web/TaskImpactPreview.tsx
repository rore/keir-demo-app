import { useEffect, useRef, useState } from "react";

const titles = {
  CHANGE: "Will add a tag", UNCHANGED: "Already has the tag", EXCLUDED: "Doesn’t match",
  INVALID: "Cannot add the tag", FAILED: "Preview failed", UNPROCESSED: "Not checked",
};
type State = keyof typeof titles;
type Preview = {
  planId?: string;
  tag: string;
  definitive: boolean;
  stopped?: "CANCELLED" | "EXPIRED";
  counts: Record<State, number>;
  rows: { id: string; title?: string; state: State; before?: string[]; after?: string[] }[];
};
type Run = {
  id: string;
  tag: string;
  status: "READY" | "RUNNING" | "PAUSED" | "DONE";
  expired: boolean;
  expiresAt: number;
  canReconcile: boolean;
  canDispatch: boolean;
  targets: { position: number; title?: string; before?: string[]; after?: string[];
    result: "CHANGED" | "CHANGED_WITH_ERROR" | "STALE" | "SKIPPED" | "UNKNOWN" | null }[];
};
type SavedRun = Pick<Run, "id" | "status" | "tag" | "expired">;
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
  const [previewError, setPreviewError] = useState("");
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<Run>();
  const [runId, setRunId] = useState<string>();
  const [saved, setSaved] = useState<SavedRun[]>([]);
  const [pendingTag, setPendingTag] = useState<{ id: string; tag: string }>();
  const [expiryPassed, setExpiryPassed] = useState(false);
  const [running, setRunning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [confirmUncertain, setConfirmUncertain] = useState(false);
  const readSequence = useRef(0);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const confirmHeading = useRef<HTMLParagraphElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const runStatus = useRef<HTMLParagraphElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const previewErrorMessage = useRef<HTMLParagraphElement>(null);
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
  const visibleRun = run?.id === runId ? run : undefined;
  const runTag = visibleRun?.tag ?? (pendingTag?.id === runId ? pendingTag?.tag : undefined);
  const runExpired = visibleRun?.expired || expiryPassed;
  const applying = running || visibleRun?.status === "RUNNING";
  useEffect(() => {
    if (confirming) confirmHeading.current?.focus();
    else if (preview) previewHeading.current?.focus();
  }, [confirming, preview]);
  useEffect(() => {
    if (running) {
      runStatus.current?.focus({ preventScroll: true });
      runStatus.current?.scrollIntoView({ block: "center" });
    }
  }, [running]);
  useEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);
  useEffect(() => {
    if (previewError) previewErrorMessage.current?.focus();
  }, [previewError]);
  useEffect(() => {
    setExpiryPassed(false);
    if (!visibleRun || visibleRun.status !== "PAUSED" || visibleRun.expired) return;
    const timer = window.setTimeout(() => setExpiryPassed(true), Math.max(0, visibleRun.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [visibleRun]);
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
  const reset = () => { setChecked(undefined); setConfirming(false); setError(""); setPreviewError(""); };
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
      if (!operation.signal.aborted) setPreviewError(failure instanceof Error ? failure.message : "The preview is unavailable.");
    } finally {
      if (pending.current?.controller === operation) { pending.current = null; setBusy(false); }
    }
  }
  async function readRun(id = runId, reveal = false) {
    const sequence = ++readSequence.current;
    if (id) setRunId(id);
    if (id !== run?.id) setRun(undefined);
    try {
      const { runs } = await request<{ runs: SavedRun[] }>("runs", "GET");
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
        if (reveal) requestAnimationFrame(() => {
          if (sequence === readSequence.current && runStatus.current?.offsetParent)
            runStatus.current.scrollIntoView({ block: "center" });
        });
        if (current.targets.some(({ result }) => result === "CHANGED" || result === "CHANGED_WITH_ERROR")) refresh();
      }
    } catch (failure) {
      if (sequence !== readSequence.current) return;
      setError("The saved run is unavailable. Check saved run before starting another.");
    }
  }
  async function act(id: string, action: "confirm" | "resume" | "cancel" | "reconcile") {
    const dispatch = action === "confirm" || action === "resume";
    if (dispatch && runBusy.current) return;
    const previousRun = run;
    readSequence.current++;
    setRunId(id);
    setError("");
    if (dispatch) {
      runBusy.current = true;
      setRunning(true); setConfirming(false); setChecked(undefined);
    }
    if (action === "confirm") {
      if (preview) setPendingTag({ id, tag: preview.tag });
      setRun(undefined);
    }
    const sequence = readSequence.current;
    try {
      const current = await request<Run>(`runs/${id}/${action}`, "POST", {});
      if (sequence !== readSequence.current && !dispatch) return;
      setRun(current);
      const { tag, status, expired } = current;
      const summary = { id: current.id, tag, status, expired };
      setSaved(values => values.some(item => item.id === current.id)
        ? values.map(item => item.id === current.id ? summary : item)
        : [summary, ...values]);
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
  return <details className="more-row task-impact" onToggle={event => {
    if (event.currentTarget.open && !preview && !running && !uncertain) void readRun(runId, true);
  }}>
    <summary><strong>Preview adding a tag</strong></summary>
    {error && <p ref={errorMessage} tabIndex={-1} role="alert">{error}</p>}
    {runId && !preview && <section aria-label="Tag run">
      {runTag && <h3>Tag run: “<span className="exact-tag">{runTag}</span>”</h3>}
      <p ref={runStatus} tabIndex={-1} role="status">{applying ? "Applying reviewed tag changes…"
        : visibleRun?.status === "DONE" ? "Run finished."
        : runExpired ? "Run expired. Preview any remaining tasks again."
        : visibleRun?.canReconcile ? "Run paused. Check the interrupted change."
        : visibleRun?.canDispatch ? "Run paused. Resume to continue."
        : visibleRun ? "Run paused. Further changes aren’t available." : uncertain || error ? "Check the saved run." : "Reading saved run…"}</p>
      <div className="personal-review-actions">
        {(uncertain || !visibleRun && error) && <button className="primary" type="button" onClick={() => void readRun()}>Check saved run</button>}
        {applying && <button className="quiet-button" type="button" onClick={() => void act(runId, "cancel")}>Cancel remaining changes</button>}
        {!running && !uncertain && visibleRun?.canReconcile && <button className="primary" type="button" onClick={() => void act(runId, "reconcile")}>Reconcile interrupted change</button>}
        {!running && !uncertain && !runExpired && visibleRun?.canDispatch && visibleRun.status === "PAUSED" && !visibleRun.canReconcile &&
          <button className="primary" type="button" onClick={() => void act(runId, "resume")}>Resume remaining changes</button>}
      </div>
      {saved.length > 1 && saved.some(item => item.id === runId) && <label className="personal-review-version">Recent tag runs <select value={runId} disabled={applying || uncertain}
        onChange={event => void readRun(event.target.value)}>
        {saved.map(({ id, status, tag, expired }, index) => {
          const current = id === visibleRun?.id ? visibleRun.status : status;
          const pastDeadline = id === visibleRun?.id ? runExpired : expired;
          // Native options collapse normal spaces, even within a quoted tag.
          const label = tag.replace(/ {2,}/g, spaces => "\u00a0".repeat(spaces.length));
          return <option key={id} value={id}>{index + 1}. “{label}” · {current !== "DONE" && pastDeadline ? "expired" : current.toLowerCase()}</option>;
        })}
      </select></label>}
      {visibleRun && <ol>{visibleRun.targets.map(({ position, title, result, before, after }) => <li key={position}>
        {title ?? "Task unavailable"} · {result ? results[result] : runExpired ? "Not applied; preview again" : "Not yet applied"}
        {before && after && <details><summary>Reviewed tags</summary>
          <p className="exact-tag">{before.join(", ") || "No tags"} → {after.join(", ")}</p>
        </details>}
      </li>)}</ol>}
    </section>}
    <form hidden={!!preview || applying || uncertain} className="task-view-settings" onSubmit={event => { event.preventDefault(); void check(); }}>
      <fieldset disabled={busy || applying || uncertain}>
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
      <div className="personal-review-actions">
        <button ref={previewButton} type="submit" className="primary" disabled={busy || applying || uncertain || !ids.length || !tag.trim()}>Preview tag changes</button>
        {busy && <button className="quiet-button" type="button" onClick={() => {
          pending.current?.controller.abort(); pending.current = null; setBusy(false); setPreviewError("Preview cancelled. No tasks changed.");
        }}>Cancel preview</button>}
      </div>
      {previewError && <p ref={previewErrorMessage} tabIndex={-1} role="alert">{previewError}</p>}
    </form>
    {preview && <section aria-label="Tag impact preview">
      <h3 ref={previewHeading} tabIndex={-1}>Preview: add “<span className="exact-tag">{preview.tag}</span>”</h3>
      <p role="status">{preview.stopped === "EXPIRED" ? "Preview expired." : preview.definitive ? "Preview complete." : "Preview incomplete."} No tasks changed.</p>
      <ul className="task-impact-counts">{Object.entries(preview.counts).filter(([, count]) => count > 0)
        .map(([state, count]) => <li key={state}>{titles[state as State]}: {count}</li>)}</ul>
      <ul>{preview.rows.map(({ id, title, state, before, after }) => <li key={id}>
        <strong>{title ?? available.get(id)?.title}</strong> · {titles[state]}
        {state === "CHANGE" && <details><summary>Before and after</summary>
          <p className="exact-tag">{before?.join(", ") || "No tags"} → {after?.join(", ")}</p>
        </details>}
      </li>)}</ul>
      {!confirming && <div className="personal-review-actions">
        {preview.planId && <button ref={applyButton} className="primary" type="button" onClick={() => setConfirming(true)}>Apply once…</button>}
        <button className="quiet-button" type="button" onClick={() => {
          reset();
          requestAnimationFrame(() => previewButton.current?.focus());
        }}>Close preview</button>
      </div>}
      {preview.planId && confirming && <div role="group" aria-label="Confirm exact tag changes">
        <p ref={confirmHeading} tabIndex={-1}>Add “<span className="exact-tag">{preview.tag}</span>” to {preview.counts.CHANGE === 1 ? "the task shown above" : `the ${preview.counts.CHANGE} tasks shown above`}? A changed task will be skipped.</p>
        <div className="personal-review-actions">
          <button className="quiet-button" type="button" onClick={() => {
            setConfirming(false);
            requestAnimationFrame(() => applyButton.current?.focus());
          }}>Keep preview only</button>
          <button className="primary" type="button" onClick={() => void act(preview.planId!, "confirm")}>Confirm tag changes</button>
        </div>
      </div>}
    </section>}
  </details>;
}
