import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export const taskViewExamples = [
  "Show open tasks with no due date.",
  "Show open tasks in High priority and Other open sections.",
  "Show open tasks grouped into Missing tags, Missing due date, and Ready. If both are missing, put the task in Missing tags.",
];

export type PersonalReviewVersion =
  | { id: string; kind: "live"; version: number }
  | { id: string; kind: "draft"; version: number; approved: boolean }
  | { id: string; kind: "proposal"; summary: string; examples: string[] };

export type PersonalReviewResult = {
  scanned: number;
  shown: number;
  hidden: number;
  failed: number;
  truncated: boolean;
  matched?: number;
  belowCutoff?: number;
  scanLimit?: number;
  sections: { id: string; label: string; matched?: number; tasks: { id: string; title: string; projectName: string; reason: string; status?: "open" | "completed" }[] }[];
};

type ReviewRequest = <T>(path: string, method: "GET" | "POST", body: object | undefined, signal: AbortSignal) => Promise<T>;
type Facts = { visible: boolean; sectionId: string; reason: string; clientRank?: "0" | "1" };
export type SearchCriteria = { terms: string[]; mode: "WHOLE_WORD" | "SUBSTRING"; ignoreCase: boolean };
export function searchOrder(criteria: SearchCriteria, first = true) {
  if (criteria.terms.length === 0) return "No search terms set";
  const terms = new Intl.ListFormat("en", { type: "disjunction" }).format(criteria.terms.map(term => `“${term}”`));
  const mode = criteria.mode === "WHOLE_WORD" ? "Whole-word" : "Substring";
  return `${mode} title matches for ${terms} ${first ? "first" : "last"} (${criteria.ignoreCase ? "ignoring case" : "case-sensitive"})`;
}
type Settings = {
  revisionId: string; version: number; draftVersion: number; generation: number; isLive: boolean; excludedProjects: string[];
  evidenceId?: string; canUseSaved: boolean; editable: boolean;
  criteria?: SearchCriteria;
  rankDirection?: "asc" | "desc";
  projects: { id: string; name: string; available: boolean }[];
  restore: { revisionId: string; version: number; excludedProjects: string[] | null; available: boolean } | null;
};
type Conflict = { caseId: string; step: string; before: Facts; suggested?: Facts; reasons: Record<string, string>; title?: string;
  task: { project: string; status: string; priority: string; tags: string[]; hasDueDate: boolean } };
type SettingsQuestions = { status: "QUESTIONS"; questions: Conflict[]; sections: { id: string; label: string }[];
  rankReasons?: Pick<Facts, "sectionId" | "clientRank" | "reason">[] };
type CheckedSettings = { status: "CHECKED"; token?: string; canApply: boolean; eligible: boolean; matchesLive: boolean;
  changed: { project?: string; title?: string; before: Facts; after: Facts }[]; results: PersonalReviewResult | null; sections: SettingsQuestions["sections"];
  collectionChanges?: Partial<Record<Change, number>>;
  mismatches?: { expected: Facts; observed: Facts }[];
  visibilityChanges: { title: string; projectName: string; before: string | null; after: string | null }[] };
type SettingsReceipt = { operationId: string; revisionId: string; applied: boolean };
type ClosedSettingsDecision = { operationId: string; status: "CLOSED"; reason?: "VIEW_CHANGED" | "CHECK_OUTDATED" };
type SettingsOperation = Pick<SettingsReceipt, "operationId" | "applied">;
type CollectionChange = keyof ReturnType<typeof import("@keir/authoring/review-comparison").compareReviewCollections>["counts"];
export const qualificationChangeLabels = {
  newlyMatchedBelowCutoff: "Now matches, below the limit",
  noLongerMatches: "No longer matches",
} satisfies Partial<Record<CollectionChange, string>>;
const comparisonLabels = { failed: "Failed", unprocessed: "Not checked", newlyVisible: "Newly shown",
  newlyHidden: "Newly hidden", aboveCutoff: "Now within the limit", belowCutoff: "Now below the limit",
  ...qualificationChangeLabels, moved: "Changed section", reordered: "Changed order", unchanged: "Unchanged" } satisfies Record<CollectionChange, string>;
type Change = keyof typeof comparisonLabels;
type Side = { state: string; sectionLabel?: string; reason?: string };
type Comparison = { truncated: boolean; counts: Partial<Record<Change, number>>;
  rows: { id: string; title: string; projectName: string; change: Change; reasonChanged: boolean; sectionLabelChanged: boolean; live: Side; draft: Side }[] };

export type SavedTaskView = { id: string; name: string; live: boolean };
type ReviewPageProps = {
  ownerId: string;
  hidden: boolean;
  refresh: number;
  returnViewId?: string;
  appliedViewId?: string;
  request: ReviewRequest;
  back: () => void;
  edit: (extensionId: string | null, name?: string, example?: string) => Promise<boolean>;
  openTask: (viewId: string, revisionId: string, taskId: string, invoker: HTMLButtonElement) => Promise<void>;
  completeTask: ReviewPageProps["openTask"];
  projects: ReactNode;
};

function TaskViewSettings({ settings, liveVersion, request, decisionPending, decide, closed, stale, showPreview, checking }: {
  settings: Settings; liveVersion?: number; request: ReviewRequest; decisionPending: boolean;
  decide: (apply: boolean, token: string, rejected: () => void) => void;
   closed: () => void; stale: () => void; showPreview: (result: PersonalReviewResult | null) => void; checking: () => void;
}) {
  const [ids, setIds] = useState(settings.excludedProjects);
  const [criteria, setCriteria] = useState(settings.criteria);
  const [questions, setQuestions] = useState<SettingsQuestions>();
  const [checked, setChecked] = useState<CheckedSettings>();
  const [expected, setExpected] = useState<(Facts | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const discard = useRef<HTMLDialogElement>(null), keepEditing = useRef<HTMLButtonElement>(null);
  const resultHeading = useRef<HTMLParagraphElement>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const dialogFocus = useRef<HTMLElement | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useLayoutEffect(() => { panelHeading.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (questions || checked) resultHeading.current?.focus();
  }, [questions, checked]);
  async function check(answers?: object[]) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    checking();
    setBusy(true);
    setError("");
    setChecked(undefined);
    showPreview(null);
    try {
      const result = await request<SettingsQuestions | CheckedSettings>("settings-preview", "POST", {
        revisionId: settings.revisionId, draftVersion: settings.draftVersion, generation: settings.generation,
        excludedProjects: ids, ...(criteria && { criteria: criteria.mode === "WHOLE_WORD"
          ? { ...criteria, terms: criteria.terms.map(term => term.trim()) } : criteria }),
        ...(answers && { expectations: answers }),
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.status === "QUESTIONS") {
        setQuestions(result);
        setExpected(result.questions.map(({ suggested }) => suggested ?? null));
      } else {
        setChecked(result);
        if (result.eligible) setQuestions(undefined);
        showPreview(result.eligible ? result.results : null);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if ([404, 409].includes(Number((failure as { status?: number })?.status))) stale();
        else setError(failure instanceof Error ? failure.message : "Daymark could not verify the settings.");
      }
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  }
  const selectionChanged = ids.length !== settings.excludedProjects.length || ids.some(id => !settings.excludedProjects.includes(id))
    || !!criteria && (criteria.mode !== settings.criteria?.mode || criteria.ignoreCase !== settings.criteria?.ignoreCase
      || criteria.terms.length !== settings.criteria?.terms.length || criteria.terms.some((term, index) => term !== settings.criteria?.terms[index]));
  const unavailableSelected = settings.projects.some(project => !project.available && ids.includes(project.id));
  const settingsVersion = `${settings.isLive ? "Live" : "Draft"} v${settings.version}`;
  const exclusions = settings.projects.filter(project => settings.excludedProjects.includes(project.id)).map(project => project.name);
  function save(apply: boolean) {
    if (busy || decisionPending || !checked?.token) return;
    decide(apply, checked.token, () => { setChecked(undefined); showPreview(null); });
  }
  function close() {
    if (busy || decisionPending) return;
    if (!selectionChanged) { closed(); return; }
    dialogFocus.current = document.activeElement as HTMLElement | null;
    discard.current?.showModal();
    keepEditing.current?.focus();
  }
  function keep() {
    discard.current?.close();
    dialogFocus.current?.focus({ preventScroll: true });
  }
  const resultText = (facts: Facts) => facts.visible
    ? `${(questions ?? checked)?.sections.find(section => section.id === facts.sectionId)?.label ?? facts.sectionId} · ${facts.reason}`
      + (facts.clientRank === undefined ? "" : facts.clientRank === "0" ? " · Matches search terms" : " · Regular order")
    : "Hidden";
  function clearPreview() {
    setChecked(undefined); setQuestions(undefined); setError(""); showPreview(null);
  }
   return <section className="task-view-settings" aria-label="Task view settings" onKeyDown={event => {
     if (event.key === "Escape" && !discard.current?.open && !busy && !decisionPending) { event.preventDefault(); close(); }
  }}>
     <h2 ref={panelHeading} tabIndex={-1}>Task view settings</h2>
       <p>{decisionPending ? `Settings for ${settingsVersion}.`
         : selectionChanged ? `Unsaved changes to ${settingsVersion}. Your view in use hasn’t changed.` : `Editing ${settingsVersion}.`}</p>
     <p>Excluded projects in {settingsVersion}: {exclusions.join(", ") || "None"}</p>
      {checked && !checked.eligible && <p ref={resultHeading} tabIndex={-1} role="status">The change could not be fully verified. Nothing was saved.</p>}
      {!!checked?.mismatches?.length && <ul aria-label="Examples that didn’t match">
        {checked.mismatches.map(({ expected, observed }, index) =>
          <li key={index}>Expected: {resultText(expected)}. The view showed: {resultText(observed)}.</li>)}
      </ul>}
     {error && <p role="alert">{error}</p>}
     {questions ? <div>
      <p ref={checked ? undefined : resultHeading} tabIndex={-1}>Decide where each affected example belongs. Then Daymark will check your choices.</p>
         {questions.questions.map(({ caseId, step, before, task, reasons, title }, index) => <fieldset key={JSON.stringify([caseId, step])} disabled={busy || decisionPending}>
           <legend>Example {index + 1} of {questions.questions.length}</legend>
           {title !== undefined && <p><strong>{title}</strong></p>}
            <p>{task.project && `${task.project} · `}{task.status.toLowerCase()} · {task.priority} priority · {task.hasDueDate ? "Has a due date" : "No due date"} · {task.tags.join(", ") || "No tags"}</p>
           <p>Previously expected: {resultText(before)}</p>
           <label>Where should this task appear? <select value={expected[index] === null ? "" : expected[index]?.sectionId ? `section:${expected[index].sectionId}` : "hidden"} onChange={event => {
             const sectionId = event.target.value === "hidden" ? "" : event.target.value.slice("section:".length);
              setExpected(values => values.map((item, at) => at === index ? { visible: !!sectionId, sectionId,
                reason: Object.hasOwn(reasons, sectionId) ? reasons[sectionId]
                  : sectionId && item?.sectionId === sectionId ? item.reason : sectionId === before.sectionId ? before.reason : "",
                ...(title !== undefined && !sectionId && { clientRank: "1" as const }),
              } : item));
             setChecked(undefined);
           }}><option value="" disabled>Choose a result</option><option value="hidden">Hidden</option>
             {questions.sections.map(section => <option key={section.id} value={`section:${section.id}`}>{section.label}</option>)}</select></label>
           {expected[index]?.visible && Object.hasOwn(reasons, expected[index].sectionId) && <p>Confirmed reason: {expected[index].reason}</p>}
            {expected[index]?.visible && !Object.hasOwn(reasons, expected[index].sectionId) && <label>What reason should appear beside it? <input maxLength={256} value={expected[index].reason}
              onChange={event => { const reason = event.target.value; setExpected(values => values.map((item, at) => at === index && item ? { ...item, reason } : item)); }} /></label>}
             {title !== undefined && expected[index]?.visible && <label>Should this title match the search terms? <select value={expected[index]?.clientRank ?? ""} onChange={event => {
               const clientRank = event.target.value === "0" ? "0" : "1";
               setExpected(values => values.map((item, at) => {
                 if (at !== index || !item || item.clientRank === clientRank) return item;
                 const confirmed = questions.rankReasons?.find(reason => reason.sectionId === item.sectionId && reason.clientRank === clientRank);
                 const reason = Object.hasOwn(reasons, item.sectionId) ? reasons[item.sectionId] : confirmed?.reason ?? "";
                 return { ...item, clientRank, reason };
               }));
               setChecked(undefined);
            }}><option value="" disabled>Choose a result</option><option value="0">Matches</option><option value="1">Doesn’t match</option></select></label>}
         </fieldset>)}
           <button type="button" className="primary" disabled={busy || decisionPending || expected.some((item, index) =>
             !item || item.visible && (!item.reason.trim() || questions.questions[index].title !== undefined && item.clientRank === undefined))}
            onClick={() => void check(questions.questions.map(({ caseId, step }, index) => ({
             caseId, step, facts: expected[index],
           })))}>Check example{questions.questions.length === 1 ? "" : "s"}</button>
       </div> : checked?.eligible ? <div>
         <p ref={resultHeading} tabIndex={-1} role="status">Unsaved preview · Checks passed</p>
          {liveVersion !== undefined && <p>Compared with Live v{liveVersion}, the view you use now.</p>}
           {checked.matchesLive && <p>Same tasks as the view you use now.</p>}
            {!!checked.collectionChanges?.reordered && <p>{checked.collectionChanges.reordered} tasks change order.</p>}
            {Object.entries(qualificationChangeLabels).map(([key, label]) => {
              const count = checked.collectionChanges?.[key as keyof typeof qualificationChangeLabels];
              return count ? <p key={key}>{label}: {count}</p> : null;
            })}
           {checked.visibilityChanges.length > 0 && <><h3>Tasks that appear or disappear</h3><ul aria-label="Tasks that appear or disappear">
            {checked.visibilityChanges.map(({ title, projectName, before, after }, index) => <li key={index}>
              <strong>{title}</strong> · {projectName}: {before ?? "Hidden"} → {after ?? "Hidden"}
            </li>)}
           </ul></>}
           <h3>Checked examples</h3>
            <ul aria-label="Checked examples">{checked.changed.map(({ project, title, before, after }, index) => <li key={index}>
             {title || project || `Example ${index + 1}`}: {resultText(before)} → {resultText(after)}
          </li>)}</ul>
         <p>{checked.canApply ? "Use this view saves the checked change and puts it in use. " : ""}Save for later keeps your current view in use.</p>
       </div> : null}
     <fieldset disabled={busy || decisionPending}>
       <legend>Excluded projects</legend>
       {settings.projects.map(project => <label key={project.id} className="personal-review-version">
         <input type="checkbox" checked={ids.includes(project.id)} disabled={!ids.includes(project.id) && (!project.available || ids.length >= 8)} onChange={event => {
           setIds(event.target.checked ? [...ids, project.id] : ids.filter(id => id !== project.id));
            clearPreview();
         }} />{project.name}
       </label>)}
      </fieldset>
      {criteria && <fieldset disabled={busy || decisionPending}>
        <legend>Match task titles</legend>
         {criteria.terms.map((term, index) => {
           const field = { value: term, maxLength: 256, onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
             setCriteria({ ...criteria, terms: criteria.terms.map((value, position) => position === index ? event.target.value : value) });
             clearPreview();
           } };
           return <div key={index} className="task-search-term">
           <label>Search term {index + 1}{criteria.mode === "SUBSTRING" || /[\r\n]/.test(term)
             ? <textarea {...field} rows={/[\r\n]/.test(term) ? 2 : 1} /> : <input {...field} />}</label>
          <button type="button" className="quiet-button" aria-label={`Remove search term ${index + 1}`} onClick={() => {
            setCriteria({ ...criteria, terms: criteria.terms.filter((_, position) => position !== index) }); clearPreview();
          }}>Remove</button>
         </div>; })}
        <button type="button" className="quiet-button" disabled={criteria.terms.length === 8} onClick={() => {
          setCriteria({ ...criteria, terms: [...criteria.terms, ""] }); clearPreview();
        }}>Add search term</button>
        <label>Match mode <select value={criteria.mode} onChange={event => {
          setCriteria({ ...criteria, mode: event.target.value === "SUBSTRING" ? "SUBSTRING" : "WHOLE_WORD" }); clearPreview();
        }}><option value="WHOLE_WORD">Whole words</option><option value="SUBSTRING">Substrings</option></select></label>
         <label className="personal-review-version"><input type="checkbox" checked={criteria.ignoreCase} onChange={event => {
          setCriteria({ ...criteria, ignoreCase: event.target.checked }); clearPreview();
        }} />Ignore case</label>
      </fieldset>}
     <div className="task-view-settings-actions">
       <button type="button" className="quiet-button" disabled={busy || decisionPending} onClick={close}>Close settings</button>
       {!decisionPending && (checked?.token ? <>
         <button type="button" className="quiet-button" disabled={busy} onClick={() => save(false)}>Save for later</button>
         {checked.canApply && <button type="button" className="primary" disabled={busy} onClick={() => save(true)}>Use this view</button>}
       </> : !questions && <button type="button" className="primary" disabled={busy || !selectionChanged || unavailableSelected} onClick={() => void check()}>Check settings</button>)}
     </div>
    <dialog ref={discard} className="detail project-delete" aria-labelledby="discard-settings-title" onCancel={event => { event.preventDefault(); keep(); }}>
      <div className="detail-heading"><h2 id="discard-settings-title">Discard your changes?</h2></div>
      <div className="member-content"><p>Your saved task view stays as it is.</p></div>
      <div className="detail-actions">
        <button ref={keepEditing} type="button" className="quiet-button" onClick={keep}>Keep editing</button>
        <button type="button" className="primary destructive" onClick={() => { discard.current?.close(); closed(); }}>Discard changes</button>
      </div>
    </dialog>
  </section>;
}

function CompareTaskViews({ liveId, draftId, request }: { liveId: string; draftId: string; request: ReviewRequest }) {
  const [result, setResult] = useState<Comparison | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    request<Comparison>(`compare/${encodeURIComponent(liveId)}/${encodeURIComponent(draftId)}`, "GET", undefined, controller.signal).then(
      value => { if (!controller.signal.aborted) setResult(value); },
      () => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [liveId, draftId, request, attempt]);
  const side = ({ state, sectionLabel, reason }: Side) => state === "SHOWN" ? `${sectionLabel}: ${reason}`
    : state === "HIDDEN" ? "Hidden" : state === "BELOW_CUTOFF" ? "Below the limit" : state === "FAILED" ? "Failed" : "Not checked";
  const countSummary = result && Object.entries(comparisonLabels)
    .filter(([key]) => result.counts[key as Change] !== undefined
      && (!result.truncated || key === "failed" || key === "unprocessed")
      && (!["failed", "unprocessed", "aboveCutoff", "belowCutoff", ...Object.keys(qualificationChangeLabels)].includes(key)
        || result.counts[key as Change]))
    .map(([key, label]) => `${result.counts[key as Change]} ${label.toLowerCase()}`).join(" · ");
  const incomplete = result && (result.truncated || result.counts.failed);
  return <section aria-label="Live and Draft comparison">
    <button type="button" className="quiet-button" aria-disabled={attempt > 0 && result === undefined} onClick={() => {
      if (attempt > 0 && result === undefined) return;
      setResult(undefined); setAttempt(value => value + 1);
    }}>{attempt === 0 ? "Compare Live and Draft" : result === null ? "Retry comparison" : "Refresh comparison"}</button>
    {!!attempt && <p role="status">{result === undefined ? "Comparing the same tasks…" : result === null ? "The comparison is unavailable."
        : <>{incomplete ? "Comparison incomplete." : ""}{countSummary ? `${incomplete ? " " : ""}${countSummary}.` : ""}</>}</p>}
    {result && <ul className="task-list">{result.rows.filter(row => row.change !== "unchanged" || row.reasonChanged || row.sectionLabelChanged).map(row => <li key={row.id}>
      <strong>{row.title}</strong> · {row.projectName}
      {row.change !== "unchanged" && ` · ${comparisonLabels[row.change]}`}
      {row.reasonChanged && " · Reason changed"}
      {row.sectionLabelChanged && " · Section name changed"}
      <p>Live: {side(row.live)} · Draft: {side(row.draft)}</p>
    </li>)}</ul>}
  </section>;
}

function versionLabel(version: PersonalReviewVersion) {
  switch (version.kind) {
    case "live": return `Live v${version.version}`;
    case "draft": return `Draft v${version.version} · ${version.approved ? "Approved" : "Checked"} · Off`;
    case "proposal": return "Proposal · Not saved";
  }
}

export function ReviewResults({ id, load, openTask, completeTask }: { id: string; load: (revisionId: string, signal: AbortSignal) => Promise<PersonalReviewResult>;
  openTask?: (taskId: string, invoker: HTMLButtonElement) => Promise<void>;
  completeTask?: (taskId: string, invoker: HTMLButtonElement) => Promise<void> }) {
  const [read, setRead] = useState<{ result?: PersonalReviewResult; pending: boolean }>({ pending: true });
  const [attempt, setAttempt] = useState(0);
  const retry = useRef<HTMLButtonElement>(null);
  const [opening, setOpening] = useState(false), [openError, setOpenError] = useState("");
  const [completedTitle, setCompletedTitle] = useState("");
  const completion = useRef<HTMLButtonElement | null>(null);
  async function complete(taskId: string, title: string, invoker: HTMLButtonElement) {
    if (!completeTask || completion.current || pending) return;
    completion.current = invoker;
    setOpenError("");
    setCompletedTitle("");
    try {
      await completeTask(taskId, invoker);
      setCompletedTitle(title);
      setRead({ result, pending: true });
      setAttempt(value => value + 1);
    } catch (failure) {
      completion.current = null;
      setOpenError(failure instanceof Error ? failure.message : "Daymark didn’t confirm completion. Refresh the review before trying again.");
    }
  }
  async function open(taskId: string, invoker: HTMLButtonElement) {
    if (!openTask || opening) return;
    setOpening(true); setOpenError("");
    try { await openTask(taskId, invoker); }
    catch {
      if (invoker.isConnected) setOpenError("This task or view changed. Refresh the review before opening the task.");
    } finally { setOpening(false); }
  }
  useEffect(() => {
    const controller = new AbortController();
    load(id, controller.signal).then(
      result => { if (!controller.signal.aborted) setRead({ result, pending: false }); },
      () => { if (!controller.signal.aborted) setRead({ pending: false }); },
    );
    return () => controller.abort();
  }, [id, load, attempt]);
  const { result, pending } = read;
  useLayoutEffect(() => {
    if (!pending && retry.current === document.activeElement) {
      retry.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    if (!pending && completion.current) {
      const invoker = completion.current;
      completion.current = null;
      if (document.activeElement === document.body || document.activeElement === invoker)
        document.getElementById("personal-review-heading")?.focus({ preventScroll: true });
    }
  }, [pending]);
  const unavailable = !result && !pending;
  const incomplete = result && (result.truncated || result.failed > 0);
  const membershipUnverified = incomplete && result.matched !== undefined;
  return <>
    <p role="status">
      {pending ? result ? "Refreshing this review…" : "Checking your Personal tasks…" : unavailable ? "Review unavailable."
        : result && <>{result.matched !== undefined
           ? incomplete ? `Review incomplete. Showing ${result.shown} of ${result.matched} tasks found so far. The full order could not be verified.`
             : `Showing ${result.shown} of ${result.matched} tasks in this view.`
          : incomplete ? `Review incomplete. Showing ${result.shown} of ${result.scanned} checked tasks.`
          : `Showing ${result.shown} of your ${result.scanned} tasks.`}
          {!incomplete && !!result.belowCutoff && ` ${result.belowCutoff} fell below the limit.`}
          {result.failed > 0 && ` Daymark could not place ${result.failed} ${result.failed === 1 ? "task" : "tasks"}.`}
          {result.truncated && result.matched === undefined && " The remaining tasks were not checked."}
          {result.scanLimit !== undefined && ` This view can check up to ${result.scanLimit} Personal tasks, including completed tasks.`}
          {membershipUnverified && openTask && " Open a project to view or complete its tasks."}
        </>}
    </p>
    {completedTitle && <p role="status">{completedTitle} completed.</p>}
    {!openError && result?.scanLimit === undefined && (unavailable || incomplete || attempt > 0) && <button ref={retry} type="button" className="quiet-button" aria-disabled={pending} onClick={() => {
      if (pending) return;
      setRead({ result, pending: true });
      setAttempt(value => value + 1);
    }}>{unavailable || incomplete || pending ? "Retry review" : "Refresh review"}</button>}
    {openError && <p role="alert">{openError}{" "}
      <button type="button" className="quiet-button" onClick={() => {
        setOpenError(""); setRead({ pending: true }); setAttempt(value => value + 1);
      }}>Refresh review</button></p>}
    {result && !incomplete && (result.scanned === 0 ? <p>No tasks in your Personal projects yet.</p>
      : result.shown === 0 && <p>This review hides all of your Personal tasks.</p>)}
    {result?.sections.filter(section => section.tasks.length).map(section => <section key={section.id} className="personal-review-section">
      <h2>{section.label} <span className="muted">({section.matched === undefined ? section.tasks.length : `${section.tasks.length} of ${section.matched}`})</span></h2>
      <ul className="task-list">{section.tasks.map(task => <li key={task.id} className={openTask && !membershipUnverified ? `task-row ${task.status ?? ""}` : undefined}>
        {completeTask && !membershipUnverified && task.status && <button type="button" className="completion" disabled={task.status === "completed"}
          aria-label={task.status === "completed" ? `${task.title}, completed` : `Complete ${task.title}`}
          onClick={event => void complete(task.id, task.title, event.currentTarget)}><span aria-hidden="true">✓</span></button>}
        {openTask && !membershipUnverified ? <div className="task-row-content"><button type="button" className="task-open" aria-label={task.title}
          aria-disabled={opening || pending} onClick={event => { if (!pending) void open(task.id, event.currentTarget); }}>
          <span>{task.title}</span><small>{task.projectName} · {task.reason}</small><span className="task-chevron" aria-hidden="true">›</span>
        </button></div> : <><strong>{task.title}</strong><p className="muted">{task.projectName} · {task.reason}</p></>}
      </li>)}</ul>
    </section>)}
  </>;
}

function TaskViewVersions({ view, ownerId, refresh, request, openTask, completeTask, management, heading, viewPicker, editAction }: {
  view: SavedTaskView; ownerId: string; refresh: number; request: ReviewRequest; openTask: ReviewPageProps["openTask"];
  completeTask: ReviewPageProps["completeTask"]; management: ReactNode; heading: ReactNode; viewPicker: ReactNode; editAction: ReactNode;
}) {
  const [listing, setListing] = useState<{ versions: PersonalReviewVersion[] } | null>();
  const [attempt, setAttempt] = useState(0);
  const [selected, select] = useState<string>();
  const [settings, setSettings] = useState<Settings | null>();
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<PersonalReviewResult | null>(null);
  const [restoring, setRestoring] = useState(false), [restoreBusy, setRestoreBusy] = useState(false);
  const [status, setStatus] = useState("");
  const savedOperationKey = `daymark-task-view-use:${ownerId}:${view.id}`;
  const [savedOperation, setSavedOperation] = useState<SettingsOperation | null>(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(savedOperationKey) ?? "null");
      return value && typeof value.operationId === "string" && typeof value.applied === "boolean" ? value : null;
    } catch { return null; }
  });
  const more = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => { if (savedOperation && more.current) more.current.open = true; }, [savedOperation]);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const restoreQuestion = useRef<HTMLParagraphElement>(null);
  const actionStatus = useRef<HTMLParagraphElement>(null);
  const actions = useRef<AbortController | null>(null);
  const resetCheckedSettings = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => actions.current?.abort(), []);
  const loadPreview = useCallback(async () => {
    if (!preview) throw new Error("Preview unavailable");
    return preview;
  }, [preview]);
  const scoped = useCallback<ReviewRequest>((path, method, body, signal) =>
    request(`${encodeURIComponent(view.id)}${path ? `/${path}` : ""}`, method, body, signal), [view.id, request]);
  const loadResult = useCallback((id: string, signal: AbortSignal) =>
    scoped<PersonalReviewResult>(`revisions/${encodeURIComponent(id)}`, "GET", undefined, signal), [scoped]);
  useEffect(() => {
    const controller = new AbortController();
    scoped<{ extensionId: string; versions: PersonalReviewVersion[] }>("", "GET", undefined, controller.signal).then(
      result => { if (!controller.signal.aborted) setListing(result.extensionId === view.id ? result : null); },
      () => { if (!controller.signal.aborted) setListing(null); },
    );
    return () => controller.abort();
  }, [attempt, scoped, view.id]);
  const versions = listing?.versions ?? [];
  const live = versions.find(item => item.kind === "live");
  const draft = versions.find(item => item.kind === "draft");
  const chosen = selected ?? live?.id;
  const version = versions.find(item => item.id === chosen);
  const editableRevision = version && version.kind !== "proposal" ? version.id : undefined;
  useEffect(() => {
    if (!editableRevision) return;
    const controller = new AbortController();
    scoped<Settings | null>(`settings?revisionId=${encodeURIComponent(editableRevision)}`, "GET", undefined, controller.signal).then(
      value => { if (!controller.signal.aborted) setSettings(value); },
      () => { if (!controller.signal.aborted) setSettings(null); });
    return () => controller.abort();
  }, [attempt, editableRevision, scoped]);
  const exactSettings = settings?.revisionId === editableRevision ? settings : null;
  useLayoutEffect(() => {
    if (restoring) restoreQuestion.current?.focus();
  }, [restoring]);
  useLayoutEffect(() => {
    if (status && document.activeElement === document.body) actionStatus.current?.focus({ preventScroll: true });
  }, [status]);
  function closeSettings() {
    setEditing(false); setPreview(null); setStatus("");
    requestAnimationFrame(() => settingsButton.current?.focus({ preventScroll: true }));
  }
  function saved(id?: string) {
     setEditing(false); setPreview(null); setSettings(undefined); setListing(undefined); select(id); setAttempt(value => value + 1);
  }
  function refreshStaleSettings() {
    saved();
    setRestoring(false);
    setStatus("This view changed in another window. Daymark is opening the current version. Review its settings before checking again.");
  }
  async function restore() {
    const previous = exactSettings?.restore;
    if (!exactSettings || !previous?.available || actions.current) return;
    const controller = new AbortController();
    actions.current = controller;
    setRestoreBusy(true); setStatus("");
    try {
      const result = await scoped<{ revisionId: string }>("restore", "POST", {
        revisionId: previous.revisionId, draftVersion: exactSettings.draftVersion, generation: exactSettings.generation,
      }, controller.signal);
      if (controller.signal.aborted || result.revisionId !== previous.revisionId) return;
      saved(result.revisionId); setRestoring(false);
      setStatus(`Version ${previous.version} is in use again.`);
    } catch { if (!controller.signal.aborted) setStatus("Daymark could not confirm the restore. Refresh the view and check which version is in use."); }
    finally { actions.current = null; if (!controller.signal.aborted) setRestoreBusy(false); }
  }
  async function settingsDecision(command?: { path: string; body: object; apply: boolean; rejected?: () => void }) {
    if (actions.current) return;
    if (command ? !!savedOperation : !savedOperation) return;
    const operation = command ? { operationId: crypto.randomUUID(), applied: command.apply } : savedOperation!;
    const { operationId } = operation;
    if (command) {
      resetCheckedSettings.current = command.rejected;
      setSavedOperation(operation);
      try { sessionStorage.setItem(savedOperationKey, JSON.stringify(operation)); } catch { /* Keep it in the current view. */ }
    }
    const controller = new AbortController();
    actions.current = controller;
    setRestoreBusy(true); setStatus("");
    const clear = () => {
      setSavedOperation(null);
      try { sessionStorage.removeItem(savedOperationKey); } catch { /* Storage may be disabled. */ }
     };
     try {
       const path = `settings-operations/${encodeURIComponent(operationId)}`;
        const result = command ? await scoped<SettingsReceipt | ClosedSettingsDecision>(command.path, "POST", { operationId, ...command.body }, controller.signal)
         : await scoped<SettingsReceipt | ClosedSettingsDecision>(path, "GET", undefined, controller.signal).catch(failure => {
           if ((failure as { status?: number })?.status !== 404 || controller.signal.aborted) throw failure;
           return scoped<SettingsReceipt | ClosedSettingsDecision>(path, "POST", {}, controller.signal);
         });
       if (controller.signal.aborted) return;
        if ("status" in result && result.status === "CLOSED" && result.operationId === operationId) {
         clear();
         resetCheckedSettings.current?.();
         resetCheckedSettings.current = undefined;
         setPreview(null);
          let changed = result.reason === "VIEW_CHANGED";
          if (result.reason === "CHECK_OUTDATED" && editing && exactSettings) {
            const revision = encodeURIComponent(exactSettings.revisionId);
            const current = await scoped<Settings | null>(`settings?revisionId=${revision}`, "GET", undefined, controller.signal).catch(
              failure => (failure as { status?: number }).status === 404 ? null : undefined);
            if (controller.signal.aborted) return;
            changed = current === null || !!current && (current.draftVersion !== exactSettings.draftVersion
              || current.generation !== exactSettings.generation);
          }
          if (changed) refreshStaleSettings();
          else setStatus(result.reason === "CHECK_OUTDATED" ? "This check is out of date. Check again."
            : "That decision wasn’t saved and can no longer go through. Check the current settings before deciding again.");
         return;
       }
       if (!("revisionId" in result) || result.operationId !== operationId || typeof result.revisionId !== "string" || !result.revisionId
           || result.applied !== operation.applied) throw new Error("Wrong settings decision");
       clear();
       resetCheckedSettings.current = undefined;
      saved(result.revisionId);
       setStatus(result.applied ? "This view is now in use." : "The checked draft was saved for later.");
    } catch (failure) {
      if (controller.signal.aborted) return;
       setStatus("Daymark could not confirm the decision. Check saved work before trying again.");
    } finally { actions.current = null; if (!controller.signal.aborted) setRestoreBusy(false); }
  }
  return <>
      <div className="task-view-controls">
        <div className="personal-review-actions">{heading}{editAction}</div>
       <details ref={more} className="task-view-more">
       <summary>View options</summary>
       <div className="task-view-options">
      {(listing === null || attempt > 0) && <button type="button" className="quiet-button" aria-disabled={listing === undefined} onClick={() => {
        if (listing === undefined) return;
        setListing(undefined); setAttempt(value => value + 1);
      }}>{listing ? "Refresh versions" : "Retry review"}</button>}
      {listing && !live && <p>This Task view is no longer in use. Reopen Task view from Tasks to see what’s available.</p>}
      {versions.length > 0 && <label className="personal-review-version">Review version
         <select value={version?.id ?? ""} disabled={editing || restoreBusy} onChange={event => { setRestoring(false); select(event.target.value); }}>
          {!version && <option value="" disabled>{chosen ? "Version unavailable" : "Choose a version"}</option>}
          {versions.map(item => <option key={item.id} value={item.id}>{versionLabel(item)}</option>)}
        </select>
      </label>}
        {savedOperation && <p role="alert">{restoreBusy ? "Checking the saved decision…" : status || "Daymark hasn’t verified the last decision."}{" "}
          {!restoreBusy && "If it wasn’t saved, checking will stop it. "}
          <button type="button" className="primary" disabled={restoreBusy}
            onClick={() => void settingsDecision()}>Check saved work</button></p>}
       {!editing && !restoring && !savedOperation && exactSettings?.canUseSaved && exactSettings.evidenceId &&
         <button type="button" className="primary" disabled={restoreBusy} onClick={() => void settingsDecision({
           path: "settings-use", apply: true, body: { revisionId: exactSettings.revisionId, evidenceId: exactSettings.evidenceId,
             draftVersion: exactSettings.draftVersion, generation: exactSettings.generation },
         })}>Use this view</button>}
        {exactSettings?.editable && <button ref={settingsButton} type="button" className="quiet-button" aria-expanded={editing} disabled={editing || restoring || restoreBusy || !!savedOperation}
          onClick={() => setEditing(true)}>Edit view settings</button>}
         {status && !savedOperation && <p ref={actionStatus} tabIndex={-1} role="status">{status}</p>}
         {editing && exactSettings && <TaskViewSettings key={`settings:${exactSettings.revisionId}:${exactSettings.generation}`} settings={exactSettings}
           checking={() => setStatus("")}
           liveVersion={live?.version} request={scoped} decisionPending={!!savedOperation || restoreBusy} closed={closeSettings} stale={refreshStaleSettings} showPreview={setPreview}
          decide={(apply, token, rejected) => void settingsDecision({
            path: apply ? "settings-apply" : "settings-save", body: { token }, apply, rejected,
          })} />}
        {!editing && !savedOperation && exactSettings?.restore && <section aria-label="Restore an earlier view">
         {restoring ? <>
            <p ref={restoreQuestion} tabIndex={-1}>Put approved version {exactSettings.restore.version} back in use. The current draft stays saved.</p>
            <p>Excluded projects: {exactSettings.restore.excludedProjects?.join(", ") || (exactSettings.restore.excludedProjects ? "None" : "Built into the saved rule")}</p>
            <p>Task-by-task changes are unavailable for this earlier version.</p>
           <button type="button" className="quiet-button" disabled={restoreBusy} onClick={() => {
             setRestoring(false); requestAnimationFrame(() => restoreButton.current?.focus());
           }}>Cancel</button>{" "}
           <button type="button" className="primary" disabled={restoreBusy} onClick={() => void restore()}>Restore this view</button>
         </> : <button ref={restoreButton} type="button" className="quiet-button" disabled={!exactSettings.restore.available}
           onClick={() => setRestoring(true)}>Restore previous view · v{exactSettings.restore.version}</button>}
        </section>}
          {!editing && live && draft && <CompareTaskViews key={`${live.id}:${draft.id}`} liveId={live.id} draftId={draft.id} request={scoped} />}
       </div>
          </details>
      </div>
      <div className="task-view-choices">
        {viewPicker}
        {!editing && !restoring && !savedOperation && management}
        {draft && !editing && <p className="muted">A saved change is waiting.</p>}
      </div>
       {!listing && <p role="status">{listing === null ? "Review unavailable." : "Checking saved reviews…"}</p>}
       {!editing && exactSettings?.criteria && <p>{searchOrder(exactSettings.criteria, exactSettings.rankDirection === "asc")}.</p>}
       {editing && preview ? <section aria-label="Unsaved Task view preview"><h2>Unsaved preview</h2>
         <ReviewResults id="settings-preview" load={loadPreview} />
        </section> : version?.kind === "proposal" ? <section aria-label="Proposed review">
        <p>{version.summary}</p>
        <ul>{version.examples.map((example, index) => <li key={index}>{example}</li>)}</ul>
        </section> : version ? <>{version.kind === "draft" && <p>{versionLabel(version)}</p>}
            <ReviewResults key={`results:${version.id}:${attempt}:${refresh}`} id={version.id} load={loadResult}
             completeTask={!editing && version.kind === "live" ? (taskId, invoker) => completeTask(view.id, version.id, taskId, invoker) : undefined}
             openTask={!editing && version.kind === "live" ? (taskId, invoker) => openTask(view.id, version.id, taskId, invoker) : undefined} /></>
        : listing && chosen && <p role="status">The requested review version is unavailable.</p>}
  </>;
}

export default function PersonalReview({ ownerId, hidden, refresh, returnViewId, appliedViewId, request, back, edit, openTask, completeTask, projects }: ReviewPageProps) {
  const [views, setViews] = useState<SavedTaskView[] | null>();
  const [selected, select] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [opening, setOpening] = useState<"idle" | "opening" | "failed">("idle");
  const heading = useRef<HTMLHeadingElement>(null);
  const focusPicker = useRef(false);
  const storageKey = `daymark-task-view:${ownerId}`;
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    request<{ views: SavedTaskView[] }>("", "GET", undefined, controller.signal).then(({ views }) => {
      if (controller.signal.aborted) return;
      let preferred: string | null = null;
      try { preferred = localStorage.getItem(storageKey); } catch { /* Storage can be disabled. */ }
      const live = views.filter(view => view.live);
      select(live.find(view => view.id === returnViewId)?.id ?? live.find(view => view.id === preferred)?.id ?? live[0]?.id);
      setViews(views);
    }, () => { if (!controller.signal.aborted) setViews(null); });
    return () => controller.abort();
  }, [request, returnViewId, storageKey, attempt]);
  useEffect(() => {
    if (!views) return;
    try {
      if (selected) localStorage.setItem(storageKey, selected);
      else localStorage.removeItem(storageKey);
    } catch { /* This browser cannot remember the choice. */ }
  }, [selected, storageKey, views]);
  const active = views?.find(view => view.live && view.id === selected);
  useLayoutEffect(() => {
    if (active && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [active?.id]);
  const busy = opening === "opening";
  async function open(id: string | null, title?: string, example?: string) {
    setOpening("opening");
    if (!await edit(id, title, example)) setOpening("failed");
  }
  const newName = name.trim() || (views?.length === 0 ? "Weekly review" : undefined);
  const setup = views && <form className="task-view-setup" onSubmit={event => { event.preventDefault(); void open(null, newName); }}>
    <label className="personal-review-version">View name
      <input value={name} placeholder={views.length ? "High priority" : "Weekly review"} maxLength={80} onChange={event => setName(event.target.value)} />
    </label>
    <button className="primary" disabled={busy || views.length > 0 && !name.trim()}>
      {busy ? "Opening Task view…" : views.length ? "Create task view" : "Set up task view"}</button>
  </form>;
  const unfinished = <>
    {views?.filter(view => !view.live).map(view => <p key={view.id}>{view.name}{" "}
      <button type="button" className="quiet-button" disabled={busy} onClick={() => void open(view.id)}>Resume setup</button>
    </p>)}
  </>;
  const management = views?.length ? <details className="task-view-new"><summary>New task view</summary>
    <div>{setup}{active && unfinished}</div>
  </details> : setup;
  const title = <>
    <button type="button" className="quiet-button task-view-back" onClick={back}><span aria-hidden="true">← </span>Back to Tasks</button>
    <h1 id="personal-review-heading" tabIndex={-1} ref={heading}>{active?.name ?? "Task view"}</h1>
  </>;
  return <main className="task-main personal-review" aria-label="Task view" hidden={hidden}>
    <div className="task-layout">
    {projects}
    <div className="personal-review-content">
      {!active && <div className="personal-review-actions">{title}</div>}
      {!active && <p className="muted">Across all your Personal projects</p>}
      {!views && <p role="status">{views === null ? "Review unavailable." : "Checking saved reviews…"}</p>}
      {views === null && <button type="button" className="quiet-button" onClick={() => { setViews(undefined); setAttempt(value => value + 1); }}>Retry review</button>}
      {views && !active && <p>No Task view is in use yet. Choose which tasks to show and how to group them. Your Task view leaves the original tasks unchanged.</p>}
      {views?.length === 0 && <section className="task-view-intro" aria-label="What you can ask for">
        <h2>What you can ask for</h2>
        <ul>{taskViewExamples.map(text => <li key={text}><button type="button" className="quiet-button" disabled={busy}
          onClick={() => void open(null, newName, text)}>{text}</button></li>)}</ul>
        <p>Describe your view to the assistant, then check and preview it on your tasks before putting it in use.</p>
      </section>}
      {!active && <>{unfinished}{management}</>}
      {opening === "failed" && <p role="alert">Task view couldn’t open. Try the same action again to check the previous attempt.</p>}
      {active && <TaskViewVersions key={active.id} view={active} ownerId={ownerId} refresh={refresh} request={request} openTask={openTask} completeTask={completeTask}
        heading={title} management={management} viewPicker={<>
          <label className="personal-review-version">Task view
            <select ref={picker => {
              if (!picker || !focusPicker.current) return;
              focusPicker.current = false;
              picker.focus({ preventScroll: true });
            }} value={active.id} disabled={busy} onChange={event => {
              focusPicker.current = document.activeElement === event.currentTarget;
              select(event.target.value);
            }}>
              {views?.filter(view => view.live).map(view => <option key={view.id} value={view.id}>{view.name}</option>)}
            </select>
          </label>
          {active.id === appliedViewId && <p role="status">{active.name} is now in use.</p>}
        </>} editAction={<button type="button" className="quiet-button task-view-edit" disabled={busy}
           onClick={() => void open(active.id)}>Edit in Studio</button>} />}
    </div>
    </div>
  </main>;
}
