import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Collection, State, StudioTarget } from "./Studio";
import { pendingRequests } from "./Studio";
import { describeRule } from "./rule-description";
import { MiniAppRules, RuleSummary, Suggestions } from "./SharedCompletionStudio";

export function CustomizationsPage({ scopeControl, action, children }: { scopeControl?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return <main className="customizations-main" aria-labelledby="customizations-heading">
    <header className="collection-heading">
      <h1 id="customizations-heading" tabIndex={-1}>Customizations</h1>
      {action}
    </header>
    {scopeControl}
    {children}
  </main>;
}

export default function Customizations({ request, changed, beforeSelectionChange, open, projects, focusAction = "", notice = "", scopeControl, hasUnsentText = () => false }: {
  hasUnsentText?: (extensionId: string) => boolean;
  request: <T>(path: string, method?: string, body?: object) => Promise<T>;
  changed: (generation: number) => void;
  beforeSelectionChange: () => void;
  open: (target?: StudioTarget) => void;
  projects: { id: string; name: string }[];
  focusAction?: string;
  notice?: string;
  scopeControl?: ReactNode;
}) {
  const [state, setState] = useState<Collection | null>(null);
  const [loadingMore, setLoadingMore] = useState("");
  const [loadedItems, setLoadedItems] = useState(false);
  const [moreError, setMoreError] = useState("");
  const lifetime = useRef(0), paging = useRef(false);
  const [error, setError] = useState(false);
  const [recoveries, setRecoveries] = useState<ReturnType<typeof pendingRequests>>([]);
  const [retry, setRetry] = useState(0);
  const [deletion, setDeletion] = useState<{ id: string; name: string; shown: string; draftVersion: number; generation: number; selected: boolean; message: string; blocked: boolean; uncertain: boolean } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState("");
  const deletingRef = useRef(false);
  const keepCustomization = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ request, changed });
  callbacks.current = { request, changed };
  useEffect(() => {
    let current = true;
    ++lifetime.current; paging.current = false; deletingRef.current = false; setDeletion(null); setDeleting(false); setLoadingMore(""); setLoadedItems(false);
    setError(false);
    document.getElementById("customizations-heading")?.focus();
    callbacks.current.request<Collection>("extensions").then(next => {
      if (!current) return;
      callbacks.current.changed(next.selection.generation);
      setState(next);
      setRecoveries(pendingRequests(next.owner.id));
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; ++lifetime.current; };
  }, [retry]);
  useEffect(() => { if (state && focusAction) document.getElementById(focusAction)?.focus({ preventScroll: true }); }, [state?.owner.id, focusAction]);
  useLayoutEffect(() => {
    if (!deletion?.id) return;
    keepCustomization.current?.closest("section")?.scrollIntoView({ block: "nearest" });
    keepCustomization.current?.focus();
  }, [deletion?.id, deletion?.blocked, deletion?.uncertain]);
  async function loadMore() {
    const cursor = state?.next;
    if (!cursor || !state || paging.current || deletingRef.current) return;
    paging.current = true;
    const turn = lifetime.current, ownerId = state.owner.id;
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const position = { x: window.scrollX, y: window.scrollY };
    setLoadingMore("items"); setMoreError("");
    try {
      const next = await callbacks.current.request<Collection>("extensions?before=" + encodeURIComponent(cursor));
      if (lifetime.current !== turn) return;
      if (next.owner.id !== ownerId) throw new Error("Customization owner mismatch");
      setState(old => old ? { ...old, items: [...old.items, ...next.items.filter(item => !old.items.some(row => row.extension?.id === item.extension?.id))],
        next: next.next } : old);
      setLoadedItems(true);
    } catch {
      if (lifetime.current === turn) setMoreError("Earlier saved work could not be loaded. Your current list is kept; try Load more again.");
    } finally { if (lifetime.current === turn) {
      paging.current = false; setLoadingMore("");
      requestAnimationFrame(() => { if (lifetime.current === turn) { focus?.focus({ preventScroll: true }); window.scrollTo(position.x, position.y); } });
    } }
  }
  function cancelDeletion() {
    if (deletingRef.current || !deletion) return;
    const id = deletion.id;
    const turn = lifetime.current;
    setDeletion(null);
    requestAnimationFrame(() => { if (lifetime.current === turn) document.getElementById("delete-" + id)?.focus({ preventScroll: true }); });
  }
  async function confirmDeletion(id: string) {
    if (!state || deletingRef.current || paging.current) return;
    const turn = lifetime.current, ownerId = state.owner.id;
    deletingRef.current = true; setDeleting(true); setDeletion(null); setDeleteNotice("");
    try {
      const saved = await callbacks.current.request<State>(`extensions/${encodeURIComponent(id)}`);
      if (lifetime.current !== turn) return;
      if (saved.owner.id !== ownerId || saved.extension?.id !== id) throw new Error("Customization identity mismatch");
      setState(old => old ? { ...old, items: old.items.map(item => item.extension!.id === id ? { ...item, ...saved } : item) } : old);
      setDeletion({ id, name: saved.extension.name, shown: state.items.find(item => item.extension!.id === id)?.displayName ?? saved.extension.name, draftVersion: saved.draftVersion, generation: saved.selection.generation,
        selected: saved.selection.revision?.extensionId === id, message: "", blocked: false, uncertain: false });
    } catch {
      if (lifetime.current === turn) setDeleteNotice("Saved state could not be checked. Refresh the collection before confirming Delete.");
    } finally { if (lifetime.current === turn) { deletingRef.current = false; setDeleting(false); } }
  }
  async function refreshCollection(ownerId: string, turn: number, deletedId?: string) {
    const next = await callbacks.current.request<Collection>("extensions");
    if (lifetime.current !== turn) return;
    if (next.owner.id !== ownerId) throw new Error("Customization owner mismatch");
    callbacks.current.changed(next.selection.generation);
    setState(old => old ? { ...old, ...next, next: loadedItems ? old.next : next.next,
      items: loadedItems ? [...next.items, ...old.items.filter(item => item.extension!.id !== deletedId && !next.items.some(row => row.extension!.id === item.extension!.id))] : next.items } : next);
  }
  async function refreshDeletion() {
    if (!state || !deletion || deletingRef.current) return;
    const snapshot = deletion, turn = lifetime.current, ownerId = state.owner.id;
    deletingRef.current = true; setDeleting(true);
    try {
      const saved = await callbacks.current.request<State>(`extensions/${encodeURIComponent(snapshot.id)}`).catch(failure => {
        if ((failure as { status?: number }).status === 404) return null;
        throw failure;
      });
      if (lifetime.current !== turn) return;
      if (saved && (saved.owner.id !== ownerId || saved.extension?.id !== snapshot.id)) throw new Error("Customization identity mismatch");
      await refreshCollection(ownerId, turn, saved ? undefined : snapshot.id);
      if (lifetime.current !== turn) return;
      if (saved) setState(old => old ? { ...old, items: old.items.map(item => item.extension!.id === snapshot.id ? { ...item, ...saved } : item) } : old);
      setDeletion(null); setDeleteNotice(saved ? "Saved state refreshed. Review the customization and confirm Delete again." : "That customization is unavailable. Your collection was refreshed.");
      requestAnimationFrame(() => { if (lifetime.current === turn) (document.getElementById("delete-" + snapshot.id) ?? document.getElementById("customizations-heading"))?.focus({ preventScroll: true }); });
    } catch { if (lifetime.current === turn) setDeletion({ ...snapshot, message: "Saved state could not be refreshed. Try Refresh collection again before confirming." }); }
    finally { if (lifetime.current === turn) { deletingRef.current = false; setDeleting(false); } }
  }
  async function deleteCustomization() {
    if (!state || !deletion || deletingRef.current || paging.current || deletion.blocked) return;
    const snapshot = deletion, turn = lifetime.current, ownerId = state.owner.id;
    deletingRef.current = true; setDeleting(true); setDeleteNotice("");
    if (snapshot.selected) beforeSelectionChange();
    try {
      const receipt = await callbacks.current.request<{ extensionId: string; deletedAt: number }>(`extensions/${encodeURIComponent(snapshot.id)}/delete`, "POST", {
        expectedName: snapshot.name, draftVersion: snapshot.draftVersion, generation: snapshot.generation,
      });
      if (lifetime.current !== turn) return;
      if (receipt.extensionId !== snapshot.id || !Number.isSafeInteger(receipt.deletedAt) || receipt.deletedAt < 0) throw new Error("Unconfirmed deletion");
      setState(old => old ? { ...old, items: old.items.filter(item => item.extension!.id !== snapshot.id) } : old);
      setDeletion(null); setDeleteNotice(`“${snapshot.shown}” was deleted.`);
      try { await refreshCollection(ownerId, turn, snapshot.id); }
      catch { if (lifetime.current === turn) setDeleteNotice(`“${snapshot.shown}” was deleted. Current selection could not be checked. Refresh the collection before making another change.`); }
      requestAnimationFrame(() => { if (lifetime.current === turn) document.getElementById("customizations-heading")?.focus({ preventScroll: true }); });
    } catch (failure) {
      if (lifetime.current !== turn) return;
      const problem = failure as { status?: number; code?: string };
      const busy = problem.code === "CUSTOMIZATION_BUSY";
      const rejected = !!problem.status && problem.status >= 400 && problem.status < 500;
      setDeletion({ ...snapshot, blocked: rejected, uncertain: !rejected, message: busy
        ? "Open this customization and use Stop, then wait for authoring to settle before deleting it."
        : rejected ? "This customization or its selection changed, or it is unavailable. Refresh the collection and confirm again."
           : "Deletion could not be confirmed. It may have finished. Retry deletion with the same confirmation to finish deleting it if it’s still there." });
    } finally { if (lifetime.current === turn) { deletingRef.current = false; setDeleting(false); } }
  }
  // Opening Studio without sending anything leaves an empty item. It is reused, and listed only while it holds unsent text.
  const visible = state?.items.filter(item => !item.unused || hasUnsentText(item.extension!.id)) ?? [];
  const reusable = state?.items.find(item => item.unused && !hasUnsentText(item.extension!.id))?.extension?.id;
  return <CustomizationsPage scopeControl={scopeControl}
    action={<button id="new-customization" className="primary customization-start" onClick={() => open(reusable ? { extensionId: reusable } : undefined)}>New customization</button>}>
    {state?.executionAvailability?.available === false && <p role="status">{state.executionAvailability.message || "Task customizations cannot run in this installation yet. Your tasks still work."}</p>}
    {notice && <p role="status">{notice}</p>}
    {deleteNotice && <p role="status">{deleteNotice} <button className="quiet-button" onClick={() => setRetry(old => old + 1)}>Refresh collection</button></p>}
    <div className="customization-list">
    {error ? <div className="error" role="alert">Customizations could not be checked. <button onClick={() => setRetry(old => old + 1)}>Try again</button></div>
      : !state ? <p className="customization-empty" role="status">Loading your customizations…</p> : !visible.length ? !state.next && <div className="customization-empty"><p>No Personal customizations yet.</p>
        <p>A customization is a rule Daymark follows{state.executionAvailability?.tasks && " when you add or complete a task"}. Describe it in your own words. You review it and its examples before anything is on.</p>
        {state.executionAvailability?.tasks && <Suggestions />}</div> : visible.map(item => {
        const selection = item.reviewSelection ?? (state.selections ? state.selections[item.extension!.hookId ?? ""] : state.selection);
        const selected = selection?.revision;
        const selectedItem = selected?.extensionId === item.extension!.id;
        const inUse = selectedItem && selection?.eligible && !item.retired;
        const projectName = (id: string) => projects.find(project => project.id === id)?.name;
        const behavior = inUse ? describeRule(selected?.ruleDescription, projectName) : null;
        const changes = !!item.draft && (!selectedItem || item.draft.id !== selected?.id);
        const proposed = item.draft && (!inUse || item.draft.id !== selected?.id)
          ? describeRule(item.draft.ruleDescription, projectName) : null;
         const personalReview = item.extension!.hookId === "PersonalReview";
         const draftBlocked = changes && item.reviewBlocked;
         const status = item.retired ? "Retired · history only" : draftBlocked && inUse ? "In use · Draft unavailable"
           : draftBlocked && !selectedItem ? "Draft unavailable · Off"
           : selectedItem ? inUse ? changes ? item.approved ? "In use · Approved changes ready to turn on" : "In use · Changes in progress" : "In use" : "Couldn’t check what’s in use"
          : item.turnedOff ? "Turned off" : item.approved ? "Approved · Off" : item.draft ? "Draft · Off" : item.extension!.hookId ? "Off" : item.unused ? "Not sent yet" : "In discussion";
         const name = item.displayName ?? item.extension!.name;
        const waiting = !item.retired && (item.waiting === "proposal" ? "A new proposal is waiting for your review." : item.waiting === "expired" ? "The last proposal can no longer be confirmed. Open it to ask again." : item.waiting === "reply" ? "The assistant replied. It is waiting for you." : "");
         return <article key={item.extension!.id} className={`customization-card${personalReview ? " task-view-card" : ""}`} aria-label={name}>
          <div className="customization-copy"><div className="customization-title"><h2>{name}</h2><span className={`state-badge ${inUse ? "in-use" : ""}`}>{status}</span></div>
            {waiting && <p className="customization-waiting"><strong>{waiting}</strong></p>}
            {item.retired && <p>This earlier customization cannot run or be resumed. Its saved source, examples and history remain available.</p>}
             {!item.retired && inUse && selected?.rules && <div className="customization-behavior"><h3>What’s in use</h3>
                {selected.reviewView ? <MiniAppRules review={{ rules: selected.rules }} view={selected.reviewView} criteria={selected.reviewCriteria} bare />
                 : personalReview ? <p>Open Studio to inspect the saved Task view.</p>
                   : <RuleSummary rules={selected.rules} title={name} />}</div>}
            {draftBlocked === "project" && <p>A Personal project referenced by this draft is deleted or unavailable. Open Studio to revise it.</p>}
              {!item.retired && item.draft?.rules && (!inUse || item.draft.id !== selected?.id) && <div className="customization-behavior"><h3>{item.turnedOff ? "What it did" : item.approved && !draftBlocked ? "What it will do when on" : "Saved draft"}</h3>
                {personalReview && inUse ? <p>A saved change is waiting. Open Studio to compare it with the view in use.</p>
                   : item.draft.reviewView ? <MiniAppRules review={{ rules: item.draft.rules }} view={item.draft.reviewView} criteria={item.draft.reviewCriteria} bare />
                 : personalReview ? <p>Open Studio to inspect this Task view draft.</p>
                   : <RuleSummary rules={item.draft.rules} title={name} />}</div>}
           {!item.retired && behavior && !selected?.rules && <p className="customization-line">{proposed && <span>In use </span>}{behavior.complete ? behavior.line : behavior.summary}</p>}
           {!item.retired && proposed && !item.draft?.rules && <p className="customization-line">{selectedItem && <span>New version </span>}{proposed.complete ? proposed.line : proposed.summary}</p>}
            {!item.retired && !behavior && !selected?.rules && inUse && <p>The behavior description is unavailable. Open the conversation to inspect what’s in use.</p>}
            {!item.retired && !proposed && item.draft && !item.draft.rules && (!inUse || item.draft.id !== selected?.id) && <p>The proposed behavior description is unavailable. Open the conversation to inspect this proposal.</p>}
            {item.requestExcerpt && /^Untitled/.test(name) && <p className="muted">Started with: “{item.requestExcerpt}”</p>}
          </div>
          <div className="customization-actions"><button id={`edit-${item.extension!.id}`} className="secondary" disabled={deleting} onClick={() => open({ extensionId: item.extension!.id })}>{item.retired ? "Open history" : item.waiting === "proposal" ? "Review proposal" : item.waiting === "expired" ? "Open and ask again" : changes && !item.turnedOff ? "Continue changes" : "Open"}<span aria-hidden="true"> →</span></button>
             {!personalReview && <button id={`delete-${item.extension!.id}`} className="quiet-button" disabled={deleting || !!loadingMore} onClick={() => void confirmDeletion(item.extension!.id)}>Delete<span className="sr-only"> {name}</span></button>}</div>
           {deletion?.id === item.extension!.id && <section className="customization-delete" aria-labelledby="customization-delete-title" onKeyDown={event => {
             if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelDeletion(); }
           }}>
            <h3 id="customization-delete-title">Delete “{deletion.shown}”?</h3>
            <p>This removes the customization from your saved work. You cannot undo this here. Your tasks stay unchanged.</p>
            {deletion.selected && <p>This customization is in use. Deleting it also turns it off.</p>}
            {deletion.message && <p role="alert">{deletion.message}</p>}
             <div className="customization-delete-actions">
               <button ref={keepCustomization} className="quiet-button" disabled={deleting} onClick={cancelDeletion}>Cancel</button>
               {deletion.blocked && <button className="quiet-button" disabled={deleting} onClick={() => void refreshDeletion()}>Refresh collection</button>}
               <button id="customization-delete-confirm" className="primary destructive" disabled={deleting || deletion.blocked} onClick={() => void deleteCustomization()}>{deleting ? "Deleting…" : deletion.uncertain ? "Retry deletion" : `Delete “${deletion.shown}”`}</button>
             </div>
          </section>}
        </article>;
      })}
    </div>
    {(state?.next || loadedItems) && <button disabled={!!loadingMore || deleting} aria-disabled={!state?.next} onClick={() => void loadMore()}>{state?.next ? "Load more customizations" : "All customizations loaded"}</button>}
    {moreError && <p role="status">{moreError}</p>}
    {!!recoveries.length && <section aria-label="Submitted requests"><h2>Submitted requests</h2><p>Check what was saved before deciding whether to retry.</p>
      {recoveries.map((item, index) => <p key={item.entryId}><button onClick={() => open({ extensionId: item.turn.target.kind === "create" ? null : item.turn.target.extensionId,
        conversationId: item.turn.conversationId, recoveryId: item.entryId })}>Check submitted request {index + 1}</button></p>)}
    </section>}
  </CustomizationsPage>;
}
