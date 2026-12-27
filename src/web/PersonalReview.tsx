import { useEffect, useRef, useState } from "react";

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
  sections: { id: string; label: string; tasks: { id: string; title: string; projectName: string; reason: string }[] }[];
};

type ReviewPageProps = {
  initialId?: string;
  loadVersions: (signal: AbortSignal) => Promise<{ versions: PersonalReviewVersion[]; extensionId: string | null }>;
  loadResult: (revisionId: string, signal: AbortSignal) => Promise<PersonalReviewResult>;
  back: () => void;
  backLabel: "Back to Tasks" | "Back to Studio";
  edit?: (extensionId: string | null) => void;
};

function versionLabel(version: PersonalReviewVersion) {
  switch (version.kind) {
    case "live": return `Live v${version.version}`;
    case "draft": return `Draft v${version.version} · ${version.approved ? "Approved" : "Checked"} · Off`;
    case "proposal": return "Proposal · Not saved";
  }
}

function ReviewResults({ id, load }: { id: string; load: ReviewPageProps["loadResult"] }) {
  const [read, setRead] = useState<{ result?: PersonalReviewResult; pending: boolean }>({ pending: true });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    load(id, controller.signal).then(
      result => { if (!controller.signal.aborted) setRead({ result, pending: false }); },
      () => { if (!controller.signal.aborted) setRead({ pending: false }); },
    );
    return () => controller.abort();
  }, [id, load, attempt]);
  const { result, pending } = read;
  const unavailable = !result && !pending;
  const incomplete = result && (result.truncated || result.failed > 0);
  return <>
    <p role="status">
      {pending ? result ? "Refreshing this review…" : "Checking your Personal tasks…" : unavailable ? "Review unavailable."
        : result && <>{incomplete && "Review incomplete. "}
          {result.shown} shown · {result.hidden} hidden · {result.failed} failed · {result.scanned} scanned.
          {result.truncated && " The remaining tasks were not checked."}
        </>}
    </p>
    {(unavailable || incomplete || attempt > 0) && <button type="button" className="quiet-button" aria-disabled={pending} onClick={() => {
      if (pending) return;
      setRead({ result, pending: true });
      setAttempt(value => value + 1);
    }}>{unavailable || incomplete || pending ? "Retry review" : "Refresh review"}</button>}
    {result && !incomplete && (result.scanned === 0 ? <p>No tasks in your Personal projects yet.</p>
      : result.shown === 0 && <p>This review hides all of your Personal tasks.</p>)}
    {result?.sections.filter(section => section.tasks.length).map(section => <section key={section.id} className="personal-review-section">
      <h2>{section.label} <span className="muted">({section.tasks.length})</span></h2>
      <ul className="task-list">{section.tasks.map(task => <li key={task.id}>
        <strong>{task.title}</strong>
        <p className="muted">{task.projectName} · {task.reason}</p>
      </li>)}</ul>
    </section>)}
  </>;
}

export default function PersonalReview({ initialId, loadVersions, loadResult, back, backLabel, edit }: ReviewPageProps) {
  const [listing, setListing] = useState<Awaited<ReturnType<ReviewPageProps["loadVersions"]>> | null>();
  const [attempt, setAttempt] = useState(0);
  const [selected, select] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    loadVersions(controller.signal).then(
      result => { if (!controller.signal.aborted) setListing(result); },
      () => { if (!controller.signal.aborted) setListing(null); },
    );
    return () => controller.abort();
  }, [attempt, loadVersions]);
  const versions = listing?.versions ?? [];
  const live = versions.find(item => item.kind === "live");
  const chosen = selected ?? initialId ?? live?.id;
  const version = versions.find(item => item.id === chosen);
  return <main className="task-main personal-review" aria-labelledby="personal-review-heading">
    <div className="personal-review-content">
      <div className="personal-review-actions">
        <button type="button" className="quiet-button" onClick={back}>{backLabel}</button>
        {listing && edit && <button type="button" className="quiet-button" onClick={() => edit(listing.extensionId)}>{listing.extensionId ? "Edit in Studio" : "Create review in Studio"}</button>}
      </div>
      <h1 id="personal-review-heading" tabIndex={-1} ref={heading}>Weekly review</h1>
      <p className="muted">Across all your Personal projects</p>
      {!listing && <p role="status">{listing === null ? "Review unavailable." : "Checking saved reviews…"}</p>}
      {(listing === null || attempt > 0) && <button type="button" className="quiet-button" aria-disabled={listing === undefined} onClick={() => {
        if (listing === undefined) return;
        setListing(undefined); setAttempt(value => value + 1);
      }}>{listing ? "Refresh versions" : "Retry review"}</button>}
      {listing && !live && <p>{versions.length ? "Nothing is live yet." : "You don’t have a Personal review yet."}</p>}
      {versions.length > 0 && <label className="personal-review-version">Review version
        <select value={version?.id ?? ""} onChange={event => select(event.target.value)}>
          {!version && <option value="" disabled>{chosen ? "Version unavailable" : "Choose a version"}</option>}
          {versions.map(item => <option key={item.id} value={item.id}>{versionLabel(item)}</option>)}
        </select>
      </label>}
      {version?.kind === "proposal" ? <section aria-label="Proposed review">
        <p>{version.summary}</p>
        <ul>{version.examples.map((example, index) => <li key={index}>{example}</li>)}</ul>
      </section> : version ? <ReviewResults key={version.id} id={version.id} load={loadResult} />
        : listing && chosen && <p role="status">The requested review version is unavailable.</p>}
    </div>
  </main>;
}
