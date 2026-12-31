import { ruleChanges, type Labelled, type Phrase, type RuleFacts } from "./rule-changes";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import StudioComposer from "./StudioComposer";
import { RuleChangeList, DecisionButton, RuleVersionSwitch, type RulePane } from "@keir/authoring/studio/rules";
import { RuleLines, RuleReturns } from "./DaymarkRules";
export { RuleLines, RuleSummary } from "./DaymarkRules";
import { MoreRow } from "./MoreRow";
import { AssistantSetup, canConfigureAssistant } from "./Studio";
import { ReviewResults, qualificationChangeLabels, searchOrder, taskViewExamples, type PersonalReviewResult, type SearchCriteria } from "./PersonalReview";
import TeamCapability, { replyText, sameJsonValue as sameValue } from "./TeamCapability";
import { elapsedTime, exactTitleText, offerTime } from "./rule-description";
import type { GuardCondition } from "./rule-description";

type CreateFields = { notes: string; tags: string[]; priority: string | null };
type ProjectLabel = { name: string; ref: string };
type ReferenceTask = { id: string; title: string; status: string; priority: string; tags: string[]; dueAt: string | null; project: ProjectLabel };
type ReadCondition = { taskId?: string; referenceProject?: ProjectLabel; lookupProject?: ProjectLabel; negated?: boolean };
type TaskResult = ({ title: string; dueAt: string | null; linked: boolean; assignee: string | null; project?: "SAME_PROJECT"; destination?: ProjectLabel } & Partial<CreateFields>)
  | { sourcePriority: string } | { sourceDueAt: string | null } | { sourceTags: string[] }
  | { sourceAfter: { priority: string; dueAt: string | null; tags: string[] } };
type Decision = { decision: "ALLOW" | "DENY"; message: string };
type CompletionBehavior = {
  conditions: ({ field: string; value: string | null; sourceProject?: ProjectLabel } & ReadCondition)[];
  when?: ConditionTree<number>;
  destination?: ProjectLabel | null;
  title: { kind: string; value?: string; prefix?: string; suffix?: string } | null;
  due: { kind: string; seconds?: number; value?: string } | null;
  linked: boolean; assignee: string | null;
  fields?: CreateFields;
  sourcePriority?: string;
  sourceTag?: string;
  createdUpdate?: boolean;
  completedUpdate?: boolean;
  afterCreate?: boolean;
  sourceDue?: NonNullable<CompletionBehavior["due"]>;
  readsCompletedTask?: boolean;
  examples: { title: string; tags: string[]; occurredAt: string; priority?: string; sourceDueAt?: string | null; openTitles?: string[];
      project?: string; projectRef?: string; openProjects?: (ProjectLabel & { titles: string[] })[]; referenceTasks?: ReferenceTask[]; expected: TaskResult | null }[];
};
type ConditionGroup<T> = { op: "all" | "any" | "not"; children: ConditionTree<T>[] };
type ConditionTree<T> = ConditionGroup<T> | T;
type GateLeaf = { field: string; value: string | boolean | null };
type GateCondition = ConditionTree<GateLeaf>;
type MiniAppFacts = Record<string, unknown>;
type Refusal = { when: Phrase; shows: Labelled };
type RelationshipWords = { fact: string; sameObject: string; condition: string; holds: string; otherwise?: string };
type MiniAppReview = {
  rules: { entrypoint: string; event: string; startedBy?: string; refuses?: Refusal; ifFails: string; notes: string[];
    returns?: { label: string; value: string }[];
    actions: { does: string; when: Phrase; values: Labelled; unset: string[]; ifNot: string; ifUnknown: string; later: { in: string; sees: string }[] }[];
    handled: { does: string; code: string }[] }[];
  gaps: { kind?: string; rule: string; what: string; checked: boolean }[];
  dependencies?: { outcome: number; mode: "independent" | "linked"; hooks: string[];
     links: { example: string; declaration: RelationshipWords; display?: RelationshipWords }[] }[];
  examples?: { id: string; kept: boolean; added?: boolean; changes: { step: number; added?: boolean; removed?: boolean; part?: string; name?: string; before?: unknown; after?: unknown }[] }[];
};
export type { RuleFacts };
type ExampleWords = { operations: Record<string, string>; fields: Record<string, string>; values: Record<string, Record<string, string>>;
  outcome?: Record<string, true | string | Record<string, string>>; done?: Record<string, Record<string, Record<string, string>>>; unchanged?: Record<string, Record<string, string>> };
type MiniAppBehavior = {
  name?: string;
  words?: ExampleWords;
  review?: MiniAppReview;
  comparison?: { version: number; rules: MiniAppReview["rules"] } | null;
  liveComparison?: { revisionId: string; version: number; rules: MiniAppReview["rules"] } | null;
  agreement: { outcomes: string[]; exclusions: string[] };
  programs: { entrypoint: string; source: string }[];
  view?: EvaluationView;
  settings?: { excludedProjects: string[]; criteria?: SearchCriteria };
  cases: { id: string; initial: MiniAppFacts; actions: { id: string; operation: string; args: MiniAppFacts }[];
    expected: { step: string; facts: MiniAppFacts }[];
    collectionExpected?: { groups: { id: string; matched: number; shown: string[] }[]; hidden: number; belowCutoff: number } }[];
  observations?: { step: string; state: "KNOWN" | "UNKNOWN"; facts?: MiniAppFacts }[][];
  outcomes?: { status: string }[];
};
function groupedCondition<T>(node: ConditionTree<T>, leaf: (value: T) => React.ReactNode): React.ReactNode {
  if (typeof node !== "object" || node === null || !("op" in node)) return leaf(node as T);
  if (node.op === "not") return <>not ({groupedCondition(node.children[0], leaf)})</>;
  return <>( {node.children.map((part, i) => <span key={i}>{i > 0 && (node.op === "all" ? " and " : " or ")}
    {groupedCondition(part, leaf)}</span>)} )</>;
}
type Behavior = CompletionBehavior | { gate: { when: GateCondition; linked: boolean; message: string; examples: {
  title: string; priority: string; tags: string[]; hasNotes: boolean; hasDueDate: boolean; linkedStatus: string | null; expect: Decision;
}[] } } | { guard: {
    team: boolean; bundle?: boolean; message: string; when?: ConditionTree<number>;
    conditions: ((GuardCondition | { field: "openMatch" | "title" | "status" | "dueAbsent"; value: string }) & ReadCondition & { projectRef?: string })[];
   examples: { project: string; projectRef?: string; tags: string[]; priority: string; hasNotes: boolean; hasDueDate: boolean; openTitles?: string[];
     openProjects?: (ProjectLabel & { titles: string[] })[]; referenceTasks?: ReferenceTask[]; expect: Decision }[];
} } | { stages: Behavior[]; stageHooks?: string[] } | { miniApp: MiniAppBehavior };
type ConfirmResult = { status: string; revisionId: string | null; draftVersion: number | null; passed: boolean | null; eligible: boolean | null };
export type EvaluationView = { entrypoint: string; sectionField: string; sections: { id: string; label: string }[];
  collection?: { groupBy: string | null; order: { field: string; direction: "asc" | "desc"; missing: "first" | "last" }[]; limit: number | null } };
type ConfirmInput = { runId: string; expectedVersion: number; offerDigest: string };
type PendingConfirm = ConfirmInput & { target: string; rejected?: true };
const exampleLimit = 16; // The native mini-app case limit.
type SuggestionPreview = { token?: string; eligible: boolean; canApply: boolean; results: PersonalReviewResult | null;
  visibilityChanges?: { title: string; projectName: string; before: string | null; after: string | null }[];
  collectionChanges?: Record<string, number>;
  outcomes: NonNullable<MiniAppBehavior["outcomes"]>; observations: NonNullable<MiniAppBehavior["observations"]> };
type SuggestionReceipt = { operationId: string; offerDigest: string; revisionId: string; evidenceId: string; applied: boolean };
type SuggestionOperation = { operationId: string; offerDigest: string; apply: boolean };
type Message = { sequence: number; id: string; role: string; text: string; offer?: Behavior | null; failedRequestId?: string; correctionExplanation?: string;
  offerDigest?: string;
  orderedExamples?: OrderedExample[]; orderedExamplesOmitted?: boolean;
  offerCheck?: { status: "CHECKED" | "CHECK_FAILED" | "CHECK_INCONCLUSIVE" | "SAVED_UNCHECKED" | "UNSAVED" | "UNKNOWN"; eligible: boolean };
  receipt?: ConfirmResult & { offerDigest?: string; offerMessageId?: string } };
type Page = { messages: Message[]; before: number | null };
type Shown = { kind: "live" | "draft" | "proposal"; id: string; offerDigest?: string };
type OrderedExample = { name: string; actions: {
  effect?: { kind: "none" } | { kind: "create"; title: string; linked: boolean; assigneeId: string | null; priority: string; notes: string; tags: string[]; dueAt: string | null }
    | { kind: "update"; fields: { priority?: string; tags?: string[]; dueAt?: string | null } };
  op: "create" | "dispatch" | "complete"; person?: { name: string; role: string }; ref: string; title?: string; priority?: string;
  tags?: string[]; notes?: string; dueAt?: string | null; occurredAt?: string; hook?: string;
  expect: { status?: string; statusCode?: number; receipt?: string; childTitle?: string; childAssigneeId?: string; reportStatus?: string; message?: string; changed?: boolean };
}[] };
type Conversation = Page & { id: string; version: number; runId: string; status: string; code?: string | null;
  progress?: { step: "WRITING" | "CHECKING" | "FIXING" | "RECHECKING"; elapsedMs: number };
  blockedBy?: string; blockedById?: string; notPrepared?: { reason: string; next?: string };
  offer: (Behavior & { digest: string; messageId?: string; orderedExamples?: OrderedExample[]; recovered?: boolean; retained?: boolean; editKind?: Shown["kind"] }) | null;
  unsavedHistoryOffer?: { id: string; behavior: Behavior; orderedExamples?: OrderedExample[]; recoveryDigest?: string };
  canConfirm: boolean; canUndoSuggestion?: boolean; offerStale?: boolean; freshTeamStart?: boolean; confirmation: ConfirmResult | null; baseDraftVersion?: number | null };
type Check = { known: boolean; task: TaskResult | Decision | null };
type LiveVersion = { behavior: Behavior; version: number | null; orderedExamples?: OrderedExample[] };
export type ActiveTeam = { status: "off"; generation: number; neutral?: boolean } | { status: "unavailable"; generation: number | null } | {
   status: "on"; label: string | null; generation: number;
 } & Omit<LiveVersion, "behavior"> & { behavior: Behavior | null };
type Review = { scope: "PERSONAL" | "TEAM"; name: string; unnamed?: boolean; draftVersion: number; behavior: Behavior | null; checked: Check[] | Check[][] | null;
   personalReviewRevisionId?: string;
  orderedExamples?: OrderedExample[];
  eligible: boolean; approved: boolean; on: boolean; occupied: boolean; occupants: string[]; token: string | null; inUse: string | null; disableToken: string | null;
  replacesActive?: boolean; turnedOff?: boolean; revoked?: boolean; recheckToken?: string; unchecked?: boolean; selectionChanged?: boolean; semanticsChanged?: boolean;
  reviewBlocked?: "project" | "description";
   editVersions?: Partial<Record<"live" | "draft", string>>;
  neutral?: boolean;
   legacyDraft: boolean; activeTeam: ActiveTeam | null; earlierPersonal?: LiveVersion };
type Snapshot = { availability: { available: boolean; code?: string | null; tasks?: boolean }; conversation: Conversation | null; review: Review; savedControls?: boolean; canContinue?: boolean;
  suggestionDecision?: SuggestionReceipt;
  closedDecision?: { operationId: string; status: "CLOSED"; reason?: "SUGGESTION_CHANGED" | "CHECK_OUTDATED" };
  recoveredSavedOffer?: { draftVersion: number; behavior: Behavior; current: boolean };
  recoveredConfirm?: { runId: string; expectedVersion: number; receipt: (ConfirmResult & { offerDigest: string }) | null } };
type DiscussionLease = { id: string | null; token: string };
type Request = <T>(path: string, method?: string, body?: object, signal?: AbortSignal) => Promise<T>;
type Discussions = { items: { id: string; title: string; createdAt: number }[]; before: string | null };
type StudioProps = {
  target: string; request: Request; back: () => void; backLabel?: string; drafts: Map<string, string | null>; draftScope: string | null;
  loadTaskView?: (revisionId: string, signal: AbortSignal) => Promise<PersonalReviewResult>;
  taskViewApplied?: () => void;
  teamControls?: { project: { id: string; name: string }; operationScope: string | null; openEarlier: () => void };
};
const discussionIdValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const studioPath = (target: string) => "shared-studio/" + encodeURIComponent(target);
export function prefillNewDiscussion(drafts: Map<string, string | null>, target: string, text: string) {
  drafts.set(`${studioPath(target)}?discussion=new`, text);
}
const studioDraftKey = (scope: string | null, path: string) => scope && `daymark-shared-studio-draft:${scope}:${path}`;
function tabValue(key: string | null) {
  try { return key ? sessionStorage.getItem(key) : null; } catch { return null; }
}
function storeTab(key: string | null, value: string | null) {
  try {
    if (key && value) sessionStorage.setItem(key, value);
    else if (key) sessionStorage.removeItem(key);
  } catch { /* The current view still works without tab storage. */ }
}
function readConfirmMarker(raw: string | null, target: string): PendingConfirm | null {
  try {
    const value = raw && JSON.parse(raw);
    if (value?.target === target && discussionIdValid(value.runId) && Number.isSafeInteger(value.expectedVersion)
      && value.expectedVersion > 0 && /^sha256:[a-f0-9]{64}$/.test(value.offerDigest)) return value;
  } catch { /* Leave unrecognized storage untouched. */ }
  return null;
}

function ExactTitle({ value, quoted = true }: { value: string; quoted?: boolean }) {
  const display = exactTitleText(value);
  return <span className="exact-title" style={{ whiteSpace: "break-spaces", overflowWrap: "anywhere" }}>
    {quoted ? `“${display}”` : display}
  </span>;
}
type ProjectLabeler = (name: string, ref?: string) => React.ReactNode;
function ruleLabels(value: Exclude<Behavior, { stages: Behavior[] } | { miniApp: MiniAppBehavior }>) {
  const projects = new Map<string, Map<string, string>>();
  const references = new Map<string, string>();
  const add = (name?: string, ref?: string) => {
    if (name === undefined || !ref) return;
    const key = name.normalize();
    if (!projects.has(key)) projects.set(key, new Map());
    projects.get(key)!.set(ref, name);
  };
  const addProject = (project?: ProjectLabel | null) => add(project?.name, project?.ref);
  if (!("gate" in value)) {
    const rule = "guard" in value ? value.guard : value;
    for (const condition of rule.conditions) if (condition.taskId) references.set(condition.taskId, "");
    for (const example of rule.examples) {
      add(example.project, example.projectRef);
      example.openProjects?.forEach(addProject);
      example.referenceTasks?.forEach(task => {
        addProject(task.project);
        if (!references.get(task.id)) references.set(task.id, task.title);
      });
      if ("expected" in example && example.expected && "destination" in example.expected) addProject(example.expected.destination);
    }
    for (const condition of rule.conditions) {
      addProject(condition.referenceProject);
      addProject(condition.lookupProject);
      if ("sourceProject" in condition) addProject(condition.sourceProject);
      if ("projectRef" in condition && typeof condition.value === "string") add(condition.value, condition.projectRef);
    }
    if ("destination" in value) addProject(value.destination);
  }
  const projectLabel: ProjectLabeler = (name, ref) => {
    const group = [...projects.get(name.normalize())?.keys() ?? []];
    return <><ExactTitle value={name} />{ref && group.length > 1 && <> (project {group.indexOf(ref) + 1})</>}</>;
  };
  const taskLabel = (id: string, title = references.get(id)) => <>
    Reference task {Array.from(references.keys()).indexOf(id) + 1}{title && <>: <ExactTitle value={title} /></>}
  </>;
  const ambiguousProjects = [...projects.values()].filter(group => group.size > 1).flatMap(group => [...group]);
  return { projectLabel, taskLabel, details: <RuleDetails projects={ambiguousProjects} references={[...references]}
    projectLabel={projectLabel} taskLabel={taskLabel} /> };
}
type RuleLabels = ReturnType<typeof ruleLabels>;
function RuleDetails({ projects, references, projectLabel, taskLabel }: { projects: [string, string][]; references: [string, string][];
  projectLabel: ProjectLabeler; taskLabel: (id: string) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (projects.length > 0 || references.length > 0) ? <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Rule details</summary>
    {open && <ul>
      {projects.map(([id, name]) => <li key={id}>{projectLabel(name, id)} · Project ID: <ExactTitle value={id} quoted={false} /></li>)}
      {references.map(([id]) => <li key={id}>{taskLabel(id)} · Task ID: <ExactTitle value={id} quoted={false} /></li>)}
    </ul>}
  </details> : null;
}
function referenceCondition({ field, value, taskId, referenceProject, negated }: ReadCondition & { field: string; value?: string | boolean | number | null }, { projectLabel, taskLabel }: RuleLabels) {
  return <>{taskLabel(taskId!, "")} in {projectLabel(referenceProject!.name, referenceProject!.ref)}:
    {" "}{field === "dueAbsent" ? "Has no due date" : <>{field === "tag" ? negated ? "Does not have exact tag" : "Has exact tag"
      : `${field[0].toUpperCase()}${field.slice(1)} is`} <ExactTitle value={String(value)} /></>}.</>;
}
function readExamples({ referenceTasks, openProjects }: { referenceTasks?: ReferenceTask[]; openProjects?: (ProjectLabel & { titles: string[] })[] }, { projectLabel, taskLabel }: RuleLabels) {
  return <>
    {referenceTasks?.map(task => <p key={task.id}>{taskLabel(task.id, task.title)}
      in {projectLabel(task.project.name, task.project.ref)}: {task.status.toLowerCase()}, {task.priority} priority,
      {" "}{task.dueAt ? `due ${offerTime(task.dueAt)}` : "no due date"}, {task.tags.length ? <>tags {task.tags.map((tag, i) =>
        <span key={tag}>{i > 0 && ", "}<ExactTitle value={tag} /></span>)}</> : "no tags"}.</p>)}
    {openProjects?.map(project => <p key={project.ref}>Other open tasks in {projectLabel(project.name, project.ref)}: {project.titles.length
      ? project.titles.map((title, i) => <span key={title}>{i > 0 && ", "}<ExactTitle value={title} /></span>) : "None"}.</p>)}
  </>;
}
const condition = ({ field, value, lookupProject, sourceProject, taskId, referenceProject, negated }: CompletionBehavior["conditions"][number], source: string, labels: RuleLabels) => {
  const { projectLabel } = labels;
  if (taskId) return referenceCondition({ field, value, taskId, referenceProject, negated }, labels);
  if (field === "duePresence" || field === "dueAbsent")
    return `The triggering task has ${value === "present" ? "a" : "no"} due date when its details are read`;
  if (sourceProject) return <>Source project: {projectLabel(sourceProject.name, sourceProject.ref)}.</>;
  if (field === "openMatch" || field === "noOpenMatch") return <>{field === "openMatch" ? "An" : "No"} open task titled <ExactTitle value={value!} /> in {lookupProject
    ? projectLabel(lookupProject.name, lookupProject.ref) : `the ${source}’s project`} (exact, case-sensitive title).</>;
  if (field === "title") return <>Exact title: <ExactTitle value={value!} quoted={false} /></>;
  if (field === "tag") return <>{negated ? "Does not have exact tag" : "Exact tag:"} <ExactTitle value={value!} /></>;
  const label = { projectId: "Project", priority: "Priority", status: "Status" }[field];
  return label ? `${label}: ${value}` : "The task has no due date.";
};
export { offerTime } from "./rule-description";
function CreationFields({ notes, tags, priority, source }: Partial<CreateFields> & { source: string }) {
  return <> {notes ? <>Notes: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>“{notes.replaceAll("\0", "␀")}”</span>.</> : "No notes."}
    {" "}{tags?.length ? `Tags: ${tags.join(", ")}.` : "No tags."}
    {" "}{priority ? `Priority: ${priority}.` : `Copy the ${source}’s priority.`}</>;
}
const taskResult = (result: TaskResult | Decision | null, example: CompletionBehavior["examples"][number], update: boolean, source: string, projectLabel: ProjectLabeler) => result && !("decision" in result)
  ? "sourceAfter" in result ? <>
    {JSON.stringify(result.sourceAfter.tags) === JSON.stringify(example.tags) && result.sourceAfter.priority === example.priority
      && result.sourceAfter.dueAt === example.sourceDueAt ? "The update leaves the task unchanged. " : ""}
    Saved priority: {result.sourceAfter.priority}. {result.sourceAfter.dueAt ? `Due ${offerTime(result.sourceAfter.dueAt)}.` : "No due date."}
    {result.sourceAfter.tags.length ? <> Saved tags: {result.sourceAfter.tags.map((tag, i) =>
      <span key={tag}>{i > 0 && ", "}<ExactTitle value={tag} /></span>)}.</> : " No tags."}
  </> : "sourceTags" in result ? <>
    {JSON.stringify(result.sourceTags) === JSON.stringify(example.tags) ? "Tags stay unchanged:" : "Saved tags in order:"}
    {" "}{result.sourceTags.map((tag, i) => <span key={tag}>{i > 0 && ", "}<ExactTitle value={tag} /></span>)}.
  </>
  : "sourceDueAt" in result ? result.sourceDueAt === example.sourceDueAt
    ? result.sourceDueAt === null ? "Still no due date." : `Due date stays ${offerTime(result.sourceDueAt)}.`
    : result.sourceDueAt === null ? "Clear the due date. No due date remains." : `Set the due date to ${offerTime(result.sourceDueAt)}.`
  : "sourcePriority" in result ? result.sourcePriority === example.priority
    ? `Priority stays ${result.sourcePriority}.` : `Change priority from ${example.priority} to ${result.sourcePriority}.`
  : <>Create <ExactTitle value={result.title} />{result.destination ? <> in {projectLabel(result.destination.name, result.destination.ref)}</>
    : result.project && " in the same project"}{result.dueAt ? `, due ${offerTime(result.dueAt)}` : ", no due date"}
    {result.linked ? `, linked to the ${source}` : ""}{result.assignee ? `, assigned to ${result.assignee}` : ""}.
    {(result.project || result.destination) && <CreationFields {...result} source={source} />}</>
  : update ? `Do not update the ${source}.` : "Create nothing.";
const historyCheckLabel = {
  CHECKED: "Checked examples", CHECK_FAILED: "Expected examples · Check failed",
  CHECK_INCONCLUSIVE: "Expected examples · Check inconclusive",
  SAVED_UNCHECKED: "Expected examples · Check unavailable", UNSAVED: "Expected examples · Draft was not saved",
  UNKNOWN: "Expected examples · Check result unknown",
};
function miniAppCheckLabel(value: MiniAppBehavior) {
  if (!value.outcomes) return historyCheckLabel.SAVED_UNCHECKED;
  if (value.outcomes.some(({ status }) => status === "FAIL")) return "Checked examples · Check failed";
  if (value.outcomes.some(({ status }) => status === "INCONCLUSIVE")) return "Checked examples · Check inconclusive";
  return historyCheckLabel.CHECKED;
}
// One rule whose title already names its event needs no second line that says so.
const titled = (rules: RuleFacts[], title?: string) => rules.length === 1 && !!title?.startsWith(rules[0].event);
function ExampleGaps({ review: { rules, gaps }, nativeTaskRules }: { review: MiniAppReview; nativeTaskRules?: boolean }) {
  const handlers = nativeTaskRules ? gaps.filter(gap => gap.kind === "handler") : [];
  const other = handlers.length ? gaps.filter(gap => gap.kind !== "handler") : gaps;
  const groups = [["The examples don’t test this:", other.filter(gap => gap.checked)],
    ["Daymark couldn’t tell whether the examples test this:", other.filter(gap => !gap.checked)]] as const;
  const list = (items: MiniAppReview["gaps"]) => <ul>{items.map(({ rule, what }, index) => <li key={index}>{rules.length > 1 && `${rule}: `}{what}</li>)}</ul>;
  return gaps.length > 0 && <section className="example-gaps" aria-label="Not tested by the examples">
    {handlers.length > 0 && <div>
      <p><strong>The task examples can’t check how this rule handles some errors.</strong></p>
      <details><summary>Technical details about these errors</summary>{list(handlers)}</details>
    </div>}
    {groups.map(([title, items]) => items.length > 0 && <div key={title}><p><strong>{title}</strong></p>{list(items.slice(0, 3))}
      {items.length > 3 && <details><summary>{items.length - 3} more</summary>{list(items.slice(3))}</details>}</div>)}
  </section>;
}
type Earlier = { version: number; behavior: MiniAppBehavior; inUse: boolean };
// A quoted message that already ends its sentence needs no second full stop.
const closed = (text: string) => /[.!?]”?$/.test(text) ? text : `${text}.`;
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);
const comparisonText = (value: string | undefined, field: string | undefined) =>
  field === "due" ? value ?? "No due date" : field === "due date" ? value ?? "Not specified"
    : field === "when it applies" && value ? sentence(value) : value ?? "not set";
// The part is named only where the same moment has more than one.
const changeName = ({ part, field }: import("@keir/authoring/studio/rule-changes").RuleChange, several: boolean) => {
  if (!field) return part;
  const label = field === "due" ? "due date" : field;
  return several ? `${part}: ${label}` : sentence(label);
};
// Left out: no comparison was asked for. Null: it could not be made, or it was made with another version.
const compare = (value: MiniAppBehavior, earlier?: Earlier | null) => {
  const prior = value.comparison, rules = value.review?.rules;
  if (prior === undefined || !rules?.length) return undefined;
  return prior && earlier && prior.version === earlier.version
    ? ruleChanges({ programs: earlier.behavior.programs, rules: prior.rules }, { programs: value.programs, rules }) : null;
};
const retainedProposalNote = "Your suggestion is unchanged.";
function sectionNames(text: string, view: MiniAppBehavior["view"]) {
  for (const { id, label } of view?.sections ?? []) {
    text = text.replaceAll(`${label} (“${id}”)`, label).replaceAll(`${label} ("${id}")`, label);
  }
  return text;
}
function taskViewOrderChange(value: MiniAppBehavior, earlier?: Earlier | null) {
  const before = earlier?.behavior.view?.sections, after = value.view?.sections;
  if (!before || !after || value.comparison?.version !== earlier?.version) return;
  const priorCollection = earlier?.behavior.view?.collection, collection = value.view?.collection;
  const beforeCriteria = earlier?.behavior.settings?.criteria, afterCriteria = value.settings?.criteria;
  if ((priorCollection || collection) && (!sameValue(priorCollection, collection) || !sameValue(beforeCriteria, afterCriteria))) {
    const summary = (view: EvaluationView["collection"], criteria?: SearchCriteria) => view ? collectionSummary(view, criteria) : "Within each section, sort by title";
    return `Before: ${summary(priorCollection, beforeCriteria)}. Now: ${summary(collection, afterCriteria)}.`;
  }
  const shared = before.filter(section => after.some(item => item.id === section.id));
  const reordered = after.filter(section => shared.some(item => item.id === section.id));
  if (shared.every((section, index) => section.id === reordered[index].id)) return;
  const names = (sections: typeof before) => sections.map(section => section.label).join(", ");
  return `Section order changes. Before: ${names(before)}. Now: ${names(after)}.`;
}
function taskViewReturnChange(value: MiniAppBehavior, earlier: Earlier | null | undefined, label: string) {
  const entrypoint = value.view?.entrypoint;
  const result = (rules: MiniAppReview["rules"] | undefined) =>
    rules?.find(rule => rule.entrypoint === entrypoint)?.returns?.find(item => item.label === label)?.value;
  const before = result(value.comparison?.rules), after = result(value.review?.rules);
  if (value.comparison && value.comparison.version === earlier?.version && before && after && before !== after) return { before, after };
}
function taskViewShowingRuleChange(value: MiniAppBehavior, earlier?: Earlier | null) {
  const shown = taskViewReturnChange(value, earlier, "shown");
  if (shown) return `The rule for showing tasks changes. Before: ${closed(shown.before)} Now: ${closed(shown.after)}`;
}
function taskViewExampleChanges(value: MiniAppBehavior, earlier?: Earlier | null) {
  const previous = earlier?.behavior;
  if (!value.view || !previous?.view || value.comparison?.version !== earlier?.version) return [];
  const view = value.view, priorView = previous.view;
  const changes = value.cases.flatMap((example, index) => {
    const action = example.actions[0];
    if (example.actions.length !== 1 || action.operation !== "tasks.review") return [];
    const matching = previous.cases.filter(item => {
      const step = item.actions[0];
      return item.actions.length === 1 && step.operation === action.operation
        && sameValue(item.initial, example.initial)
        && Object.keys(step.args).length === Object.keys(action.args).length
        && Object.entries(action.args).every(([name, value]) => sameValue(step.args[name], value));
    });
    const old = (matching.find(item => item.id === example.id) ?? (matching.length === 1 ? matching[0] : undefined))?.expected[0]?.facts;
    const next = example.expected[0]?.facts;
    if (typeof old?.visible !== "boolean" || typeof next?.visible !== "boolean" || !old.visible && !next.visible) return [];
    const from = priorView.sections.find(section => section.id === old[priorView.sectionField])?.label;
    const to = view.sections.find(section => section.id === next[view.sectionField])?.label;
    if (old.visible && !from || next.visible && !to) return [];
    const visibilityChanged = old.visible !== next.visible;
    const placement = visibilityChanged
      ? old.visible ? `was expected in ${from}, now expected to be hidden.` : `was expected to be hidden, now expected in ${to}.`
      : from === to ? "" : `expected section changes from ${from} to ${to}.`;
    const reason = old.reason !== next.reason && typeof old.reason === "string" && typeof next.reason === "string"
      && old.visible && next.visible ? `Expected reason changes from “${old.reason}” to “${next.reason}”.` : "";
    if (!placement && !reason) return [];
    const missing = [Array.isArray(action.args.tags) && action.args.tags.length === 0 && "no tags",
      action.args.hasDueDate === false && "no due date"].filter(Boolean).join(" and ");
    return [{ visibilityChanged, placementChanged: !!placement, text: `Example ${index + 1}${missing ? ` (${missing})` : ""}: ${placement}${placement && reason ? " " : ""}${reason}` }];
  });
  return changes.sort((a, b) => Number(b.visibilityChanged) - Number(a.visibilityChanged));
}
function ProposalCard({ offer, earlier, proposalEdit, retained, decisionPending, open }: {
  offer: Behavior; earlier: Earlier | null; proposalEdit?: boolean; retained?: boolean; decisionPending: boolean; open: () => void;
}) {
  const next = "miniApp" in offer ? offer.miniApp : null, rules = next?.review?.rules ?? [];
  const changes = next ? compare(next, earlier) : undefined;
  const examples = next?.view && changes ? taskViewExampleChanges(next, earlier) : [];
  const showingRule = next?.view && taskViewShowingRuleChange(next, earlier);
  const order = next && taskViewOrderChange(next, earlier);
  return <div className="studio-card">
    <p className="studio-card-title"><strong>{proposalEdit
      ? changes && earlier ? `Updated proposal compared with Live v${earlier.version}` : "Updated proposal"
      : changes && earlier ? `Proposed change to version ${earlier.version}` : changes === null ? "Proposed change" : next?.view ? "Proposed Task view" : "Proposed rule"}</strong><span className="state-badge">{decisionPending ? "Decision unverified" : "Not saved"}</span></p>
    {next?.view && changes ? <>
      {showingRule && <p>{showingRule}</p>}
      {order && <p>{order}</p>}
      {(examples.length > 0 || !order) && <p>{examples[0]?.text ?? "Choose Review to compare the Task view with the earlier version."}
        {examples.length > 1 && ` ${examples.length - 1} more changed ${examples.length === 2 ? "example" : "examples"}.`}</p>}
      </>
        : changes ? <ul>{changes.slice(0, 1).map((change, index) =>
      <li key={index}><span>{changeName(change, false)} · {change.event.toLowerCase()}</span>
        {change.whole ? change.after === undefined ? "Removed" : `Added: ${change.after}`
          : <><del>{comparisonText(change.before, change.field)}</del> → <strong>{comparisonText(change.after, change.field)}</strong></>}
      </li>
    )}{changes.length > 1 && <li className="muted">Also changes: {changes.slice(1, 3).map(change => change.part === "Stops the action" && change.field === "message" ? "the message people see when it stops them" : `${changeName(change, false).toLowerCase()} (${change.event.toLowerCase()})`).join("; ")}{changes.length > 3 && `; and ${changes.length - 3} more`}.</li>}{!changes.length && <li>The rule reads the same as before.</li>}</ul>
        : <>{next?.view ? <p>{next.view.collection ? collectionSummary(next.view.collection, next.settings?.criteria)
          : `Sections: ${next.view.sections.map(section => section.label).join(", ")}`}.</p>
            : <ul>{rules.map(rule => <li key={rule.entrypoint}>{rule.event}</li>)}</ul>}
         {changes === null && <p>Comparison unavailable. Read both versions before confirming.</p>}</>}
    {retained && <p>{retainedProposalNote}</p>}
    <button type="button" onClick={open}>Review</button>
  </div>;
}
function RuleChanges({ value, earlier }: { value: MiniAppBehavior; earlier?: Earlier | null }) {
  const changes = compare(value, earlier);
  if (!changes || !earlier) return <p>Comparison unavailable. Read both versions before confirming.</p>;
  const readable = value.view ? changes.map(change => ({
    ...change,
    before: change.before === undefined ? undefined : sectionNames(sectionNames(change.before, earlier.behavior.view), value.view),
    after: change.after === undefined ? undefined : sectionNames(sectionNames(change.after, value.view), earlier.behavior.view),
  })) : changes;
  const details = <RuleChangeList changes={readable} before={value.comparison!.rules} after={value.review!.rules}
    version={earlier.version} inUse={earlier.inUse} formatValue={comparisonText} formatField={field => field === "due" ? "due date" : field} />;
  if (value.view) {
    const examples = taskViewExampleChanges(value, earlier);
    const showingRule = taskViewShowingRuleChange(value, earlier);
    const order = taskViewOrderChange(value, earlier);
    const placementNeedsDetails = taskViewReturnChange(value, earlier, "section") && !examples.some(example => example.placementChanged);
    return <div>
      {showingRule && <p>{showingRule}</p>}
      {order && <p>{order}</p>}
      {(!order || changes.length > 0 || examples.length > 0) && <>
      <section aria-label="What changes in the examples"><h4>What changes in the examples</h4>
        {examples.length > 0 ? <ul>{examples.map(({ text }) => <li key={text}>{text}</li>)}</ul>
          : <p>No example shows the change. Compare the rules before confirming.</p>}
      </section>
      <details open={!examples.length || !!placementNeedsDetails}><summary>Exact rule changes</summary>{details}</details>
      </>}
    </div>;
  }
  return details;
}
function RuleLimits({ rules }: { rules: MiniAppReview["rules"] }) {
  const notes = [...new Set(rules.flatMap(rule => rule.notes))];
  return <>
    <h4>If something goes wrong</h4>
    {rules.map(rule => <section key={rule.entrypoint} className="rule-limit"><h5>{rule.event}</h5>
      <ul>
        <li>If the rule itself fails: {rule.ifFails}</li>
        {rule.handled.map(item => <li key={`${item.does}-${item.code}`}>If “{item.does}” is rejected ({item.code}), the rule stops there: {rule.ifFails}</li>)}
        {rule.actions.map((action, index) => <Fragment key={index}>
          <li>If “{action.does}” does not happen: {action.ifNot}</li>
          <li>If nobody can tell whether “{action.does}” happened: {action.ifUnknown}</li>
          {action.later.map((link, at) => <li key={at}>{link.in}, if “{action.does}” did not happen: {link.sees}</li>)}
        </Fragment>)}
      </ul></section>)}
    <h4>Good to know</h4>
    <ul>
      {notes.map(note => <li key={note}>{note.replace(/^The task that a rule created/, "“The linked task” is the task that a rule created")}</li>)}
      {rules.flatMap(rule => [...(rule.startedBy ? [`${rule.event}: started by ${rule.startedBy[0].toLowerCase()}${rule.startedBy.slice(1)}`] : []),
        ...rule.actions.filter(action => action.unset.length > 0).map(action => `${rule.event}, “${action.does}” leaves these as usual: ${action.unset.join(", ")}.`)])
        .map(text => <li key={text}>{text}</li>)}
    </ul>
  </>;
}
function collectionSummary({ groupBy, order, limit }: NonNullable<EvaluationView["collection"]>, criteria?: SearchCriteria) {
  const names: Record<string, [string, string]> = {
    priority: ["high priority first", "low priority first"],
    dueAt: ["earliest due date first", "latest due date first"],
    completedAt: ["oldest completion first", "newest completion first"],
    title: ["title A–Z", "title Z–A"],
  };
  const keys = order.map(({ field, direction, missing }) => {
    if (field === "clientRank") return criteria ? searchOrder(criteria, direction === "asc") : "Title match rank";
    const label = names[field]?.[direction === "asc" ? 0 : 1] ?? field;
    return field === "dueAt" || field === "completedAt" ? `${label} (missing dates ${missing})` : label;
  });
  return [...(groupBy ? ["Group by project"] : []),
    keys.length ? `Sort: ${keys.join(", then ")}` : "Sort by task ID",
    ...(limit === null ? [] : [`show up to ${limit} per ${groupBy ? "project" : "section"}`]),
  ].join("; ");
}
function ReviewSections({ view, criteria, exact = false }: { view: NonNullable<MiniAppBehavior["view"]>; criteria?: SearchCriteria; exact?: boolean }) {
  return <section aria-label="Review sections">
    <h4>{view.collection ? "Grouping and order" : "Sections in display order"}</h4>
    {view.collection && <p>{collectionSummary(view.collection, criteria)}.</p>}
    {!view.collection?.groupBy && <ol>{view.sections.map(({ id, label }) => <li key={id}>{label}{exact && <> (<code>{id}</code>)</>}</li>)}</ol>}
  </section>;
}
function showTasksSummary(rule: RuleFacts) {
  const value = rule.returns?.find(item => item.label === "shown")?.value;
  if (!value) return null;
  if (/^yes when \(?the task['’]s status is open\)?, otherwise no$/i.test(value)) return "Shows open tasks.";
  if (/^yes when \(?the task['’]s status is open and (?:the )?excluded Personal projects do not include the task['’]s project\)?, otherwise no$/i.test(value))
    return "Shows open tasks in included Personal projects.";
  const condition = /^yes when (.+), otherwise no$/i.exec(value)?.[1];
  return condition ? `Shows tasks when ${condition.replace(/the task['’]s status is open/gi, "the task is open")}.` : null;
}
export function MiniAppRules({ review: { rules }, title, bare, changed, view, criteria }: {
  review: { rules: RuleFacts[] }; title?: string; bare?: boolean; changed?: boolean; view?: MiniAppBehavior["view"]; criteria?: SearchCriteria;
}) {
  return <section aria-label="What it does" className="rule-parts">
    {!bare && <h4>{changed ? "The whole rule with this change" : "What it does"}</h4>}
    {rules.map(rule => {
      const summary = view?.entrypoint === rule.entrypoint ? showTasksSummary(rule) : null;
      return <section key={rule.entrypoint} aria-label={view?.entrypoint === rule.entrypoint ? "Task view" : rule.event}>
      {!view && !titled(rules, title) && <h5>{rule.event}</h5>}
       <RuleLines rule={rule} />
       {view?.entrypoint === rule.entrypoint ? <>
           {summary ? <p>{summary}</p> : <RuleReturns rule={{ ...rule, returns: (rule.returns ?? []).filter(item => item.label === "shown") }} />}
           <ReviewSections view={view} criteria={criteria} />
       </> : <RuleReturns rule={rule} />}
    </section>;
    })}
  </section>;
}
const isRecord = (value: unknown): value is MiniAppFacts => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (table: Record<string, string> | undefined, name: string) => table && Object.hasOwn(table, name) ? table[name] : undefined;
const fieldName = (name: string, words?: ExampleWords) => own(words?.fields, name) ?? name;
// Without the host's words, values stay exactly as they were recorded.
function factText(value: unknown, name: string, words?: ExampleWords): string {
  if (!words) return typeof value === "string" ? value : JSON.stringify(value);
  if (value === null || value === undefined || value === "" || Array.isArray(value) && !value.length || isRecord(value) && !Object.keys(value).length) return "none";
  const known = own(own(words.fields, name) ? words.values[name] : undefined, String(value));
  if (known) return known;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (isRecord(value)) return Object.entries(value).map(([part, item]) => `${fieldName(`${name}.${part}`, words)}: ${factText(item, `${name}.${part}`, words)}`).join("; ");
  if (Array.isArray(value)) return value.map(item => factText(item, name, words)).join(", ");
  if (typeof value === "string") return /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? offerTime(value) : `“${value}”`;
  return JSON.stringify(value);
}
const blank = (value: unknown) => value === null || value === undefined || value === "" || typeof value === "object" && !Object.keys(value as object).length;
const factList = (facts: MiniAppFacts, words: ExampleWords) => Object.entries(facts).map(([name, value]) => `${fieldName(name, words)}: ${factText(value, name, words)}`).join(" · ");
// A result is stated as fact only when the check saw exactly that.
function outcomeText(expected: string, seen: { state: string; facts?: MiniAppFacts } | undefined, facts: MiniAppFacts, words: ExampleWords, checked: boolean) {
  if (!checked) return `expected: ${expected}`;
  if (!seen?.facts || seen.state !== "KNOWN") return `expected: ${expected}. What happened could not be verified`;
  const different = Object.keys(facts).filter(name => !sameValue(facts[name], seen.facts![name]));
  const list = (from: MiniAppFacts) => factList(Object.fromEntries(different.map(name => [name, from[name]])), words);
  return different.length ? `did not match. Expected ${list(facts)}. Observed ${list(seen.facts)}` : expected;
}
// One line for each step: what is entered, what should happen, and what did happen once it was checked.
function shortSteps({ actions, expected }: MiniAppBehavior["cases"][number], words: ExampleWords, observed?: NonNullable<MiniAppBehavior["observations"]>[number]) {
  // Tasks a person saved are named by their action. A task the rule created is named by a generated reference:
  // .child for one created when its original was saved, .followup for one created when its original was completed.
  const latest = new Map<unknown, MiniAppFacts>(), created = new Map<unknown, { step: number; title: unknown }>();
  return actions.map(({ id, operation, args }, index) => {
    const facts = expected[index].facts, earlier = latest.get(args.savedStep), before = earlier ?? args;
    const clearsDate = operation === "tasks.saveThenClearDue";
    // The name or message a step ends with belongs to the outcome before it: created a task “Return check”.
    const outcome = Object.entries(words.outcome ?? {}).flatMap(([name, shown]) => {
      const value = name.split(".").reduce<unknown>((from, part) => isRecord(from) ? from[part] : undefined, facts);
      return blank(value) ? [] : shown === true ? factText(value, name, words) : typeof shown === "string" ? `${shown} ${factText(value, name, words)}` : own(shown, String(value)) ?? [];
    })
      .reduce<string[]>((all, text) => text.startsWith("“") && all.length ? [...all.slice(0, -1), `${all.at(-1)} ${text}`] : [...all, text], []);
    const changed = Object.keys(facts).filter(name => Object.hasOwn(before, name) && !sameValue(blank(before[name]) ? null : before[name], blank(facts[name]) ? null : facts[name]))
      .filter(name => !Object.hasOwn(words.outcome ?? {}, name) && !(clearsDate && name === "dueAt" && blank(facts[name]))).flatMap(name => isRecord(facts[name]) ? Object.entries(facts[name]).filter(([part, value]) => !blank(value) && !(part === "priority" && value === "normal") && !Object.hasOwn(words.outcome ?? {}, `${name}.${part}`)).map(([part, value]) => `its ${fieldName(part, words)}: ${factText(value, part, words)}`)
        : `${fieldName(name, words)} now ${factText(facts[name], name, words)}`);
    // Once checked, later steps build on what was seen here, not on what was expected.
    const seen = observed?.[index];
    const known = !observed ? facts : seen?.state === "KNOWN" ? seen.facts : undefined, completes = Object.hasOwn(args, "savedStep");
    const made = created.get(args.savedStep), reference = completes ? `${args.savedStep}.followup` : `${id}.child`;
    if (!completes) latest.set(id, { ...known, title: args.title });
    if ((!completes || earlier) && blank(created.get(reference)?.title)) created.set(reference, { step: index + 1, title: known?.createdTitle });
    const title = earlier?.title ?? args.title;
    const entered = Object.entries(args).filter(([name, value]) => !["title", "savedStep"].includes(name)
      && (!blank(value) || operation === "tasks.review" && name === "tags" && Array.isArray(value))
      && !(operation !== "tasks.review" && name === "priority" && value === "normal"))
      .filter(([name, value]) => !(operation === "tasks.review" && name === "projectId" && !own(words.values.projectId, String(value))))
      .map(([name, value]) => operation === "tasks.review" && name === "tags" && blank(value) ? "no tags"
        : operation === "tasks.review" && name === "hasDueDate" && typeof value === "boolean" ? value ? "has a due date" : "no due date"
          : `${name === "tags" ? "tagged" : fieldName(name, words)} ${factText(value, name, words)}`);
    // A step on a task the rule created names that task, or the step it came from when its title is not known.
    const task = title ? factText(title, "title", words) : !completes || earlier ? "" : !made ? "from an earlier step" : blank(made.title) ? `from step ${made.step}` : factText(made.title, "createdTitle", words);
    const says = (table: Record<string, Record<string, string>> = {}) => Object.entries(table).flatMap(([name, texts]) => Object.hasOwn(facts, name) ? own(texts, String(facts[name])) ?? [] : []);
    const done = says(words.done && Object.hasOwn(words.done, operation) ? words.done[operation] : undefined), effects = [...outcome, ...changed];
    const result = [...new Set([...done, ...(effects.length ? effects : done.length ? says(words.unchanged) : [])])].join(", ") || factList(facts, words);
    const stopped = facts.statusCode === 422 && !blank(facts.message) && !changed.length && (operation !== "tasks.complete" || facts.status === "OPEN");
    // Said the way a person would say it. Anything else about the step stays in the exact values.
    const verb = ((known ?? facts).statusCode === 422 ? { "tasks.add": "tries to add", "tasks.save": "tries to add", "tasks.complete": "tries to complete" } : { "tasks.add": "adds", "tasks.save": "adds", "tasks.complete": "completes" })[operation], who = own(words.values.by, String(args.by));
    const others = Object.entries(args).filter(([name, value]) => !["title", "savedStep", "by", "tags"].includes(name) && !blank(value) && !(name === "priority" && value === "normal"))
      .map(([name, value]) => `${fieldName(name, words)} ${factText(value, name, words)}`);
    const says_ = verb && who && task ? [`${who} ${verb} ${task}${blank(args.tags) ? "" : `, tagged ${factText(args.tags, "tags", words)}`}`, ...others].join(", ") : undefined;
    const text = clearsDate
      ? [`Add ${task || "a task"}`, ...entered, ...(facts.statusCode === 201 ? ["then remove its due date before the after-save rule runs"] : [])].join(", ")
      : [`${own(words.operations, operation) ?? operation}${task ? ` ${task}` : ""}`, ...entered].join(", ");
    return { id, says: says_, text,
      result: outcomeText(stopped ? `${operation === "tasks.complete" ? "stays open" : "not saved"}, and ${own(words.values.by, String(args.by)) ?? "the person"} sees ${factText(facts.message, "message", words)}` : result, observed?.[index], facts, words, !!observed) };
  });
}
const outcomeLabel: Record<string, string> = { PASS: "Matched", FAIL: "Did not match", INCONCLUSIVE: "Could not be verified" };
function CollectionExample({ example, view }: { example: MiniAppBehavior["cases"][number]; view: EvaluationView }) {
  const expected = example.collectionExpected;
  if (!expected) return null;
  const sample = example.actions.map(({ id, args }, index) => {
    const metadata = isRecord(args.collection) ? args.collection : {};
    const keys = isRecord(metadata.keys) ? metadata.keys : {};
    const group = isRecord(metadata.group) ? metadata.group : {};
    const title = typeof keys.title === "string" ? keys.title : `Sample task ${index + 1}`;
    const date = (value: unknown, name: string, missing: string) =>
      typeof value === "number" ? `${name} ${offerTime(new Date(value).toISOString())}` : missing;
    const rank = (view.collection?.order ?? []).flatMap(({ field }) => {
      if (field === "priority") return [`${String(args.priority)} priority`];
      if (field === "dueAt") return [date(keys.dueAt, "due", "no due date")];
      if (field === "completedAt") return [date(keys.completedAt, "completed", "no completion date")];
      return [];
    });
    return [id, { title, group, rank }] as const;
  });
  const rows = new Map(sample);
  return <div>
    <p><strong>Expected order</strong> · {expected.hidden} hidden, {expected.belowCutoff} below the limit</p>
    {expected.groups.map(({ id, matched, shown }, index) => {
      const group = rows.get(shown[0])?.group;
      const label = view.sections.find(section => section.id === id)?.label
        ?? (typeof group?.label === "string" ? group.label : `Group ${index + 1}`);
      return <div key={id}>
        <p>{label} · {shown.length} of {matched} matches</p>
        {!!shown.length && <ol>{shown.map(step => {
          const row = rows.get(step);
          return <li key={step}>{row?.title}{row?.rank.length ? ` · ${row.rank.join(" · ")}` : ""}</li>;
        })}</ol>}
      </div>;
    })}
  </div>;
}
function ShortExamples({ cases, outcomes, observations, words, changes, view }: Pick<MiniAppBehavior, "cases" | "outcomes" | "observations" | "view"> & { words: ExampleWords; changes?: MiniAppReview["examples"] }) {
  return <ol className="example-stories">{cases.map((example, index) => {
    const differs = changes?.find(item => item.id === example.id);
    const steps = new Set(differs?.changes.filter(({ part, name }) => !(part === "action" && name === "id")).map(({ step }) => step));
    return <li key={example.id}><h5>Example {index + 1}{!outcomes && " · Expected"}
      {outcomes?.[index] && <span className="state-badge">{outcomeLabel[outcomes[index].status] ?? outcomes[index].status}</span>}
      {differs?.added && <span className="state-badge">New</span>}</h5>
      {view?.collection && example.collectionExpected ? <CollectionExample example={example} view={view} />
        : <ol>{shortSteps(example, words, outcomes && (observations?.[index] ?? [])).map((step, at) => <li key={step.id}>
        <p>{step.says ?? step.text}{steps.has(at + 1) && !differs?.added && <span className="state-badge changed-step">Changed</span>}</p>
        <p className="example-result">{closed(sentence(outcomes ? step.result : step.result.replace(/^expected: /, "")))}</p></li>)}</ol>}</li>;
  })}</ol>;
}
function ChangedExamples({ examples, cases, words }: { examples: NonNullable<MiniAppReview["examples"]>; cases: MiniAppBehavior["cases"]; words?: ExampleWords }) {
  // A changed group of facts reads as the parts that differ, not as two full lists.
  const split = (changes: NonNullable<MiniAppReview["examples"]>[number]["changes"]) => changes.flatMap(change => {
    const { before, after, name } = change;
    if (!words || !isRecord(before) && !isRecord(after)) return [change];
    const was = isRecord(before) ? before : {}, now = isRecord(after) ? after : {};
    return [...new Set([...Object.keys(was), ...Object.keys(now)])]
      .filter(key => !sameValue(was[key], now[key]) && !(blank(was[key]) && blank(now[key])))
      .map(key => ({ ...change, name: `${name}.${key}`, before: was[key] ?? null, after: now[key] ?? null }));
  });
  const text = (value: unknown, name: string, part?: string) => value === undefined ? "left out"
    : part === "action" && name === "id" ? `“${value}”` : part === "action" ? `“${own(words?.operations, String(value)) ?? value}”` : words || typeof value !== "string" ? factText(value, name, words) : `“${value}”`;
  const parts: Record<string, string> = { initial: "Starting state", action: "Action", args: "What is entered", facts: "Expected result" };
  // Two different recorded values can read the same. Then the exact values are shown too.
  const compared = (before: unknown, after: unknown, name: string, part?: string) => {
    const was = text(before, name, part), now = text(after, name, part), exact = was === now;
    return `was ${was}${exact ? ` (${JSON.stringify(before)})` : ""}, now ${now}${exact ? ` (${JSON.stringify(after)})` : ""}`;
  };
  const short = !!words?.outcome, number = (id: string) => cases.findIndex(item => item.id === id) + 1;
  const removed = examples.filter(({ kept }) => !kept).length;
  const list = (items: number[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : `${items[0]}`;
  function overview({ id, added, changes }: typeof examples[number]) {
    if (added) return `Example ${number(id)} is new.`;
    const steps = cases[number(id) - 1]?.actions.length ?? 0, before = steps - changes.filter(item => item.added).length + changes.filter(item => item.removed).length;
    if (before !== steps) return `Example ${number(id)} changed. It now has ${steps} ${steps === 1 ? "step" : "steps"} instead of ${before}.`;
    const real = [...new Set(changes.filter(({ part, name }) => !(part === "action" && name === "id")).map(({ step }) => step))].sort((a, b) => a - b);
    const numbered = real.filter(step => step > 0);
    return !real.length ? `Example ${number(id)}: only step names changed.`
      : `Example ${number(id)} changed in ${[...(real[0] === 0 ? ["its starting state"] : []), ...(numbered.length ? [`${numbered.length > 1 ? "steps" : "step"} ${list(numbered)}`] : [])].join(" and ")}.`;
  }
  const details = <>
    <p>Steps are compared by position. A step inserted or taken out earlier shifts the ones after it.</p>
    {examples.map(({ id, kept, added, changes }) => <section key={id} aria-label={id}>
      <h5>{short && kept ? `Example ${number(id)} · ${id}` : id}</h5>
      {added ? <p>New example.</p> : kept ? <ul>{split(changes).map(({ step, added, removed, part, name, before, after }) => <li key={`${step}-${part}-${name}`}>
        {added ? `Step ${step}: the earlier version has no step at this position.` : removed ? `Step ${step}: this version has no step at this position.`
          : `${step > 0 ? `Step ${step}. ` : ""}${part === "action" && name === "id" ? "Step name" : parts[part!]}${part === "action" ? "" : `, ${fieldName(name!, words)}`}: ${compared(before, after, name!, part)}`}</li>)}</ul>
        : <p>This example is no longer included.</p>}
    </section>)}
  </>;
  return <section aria-label="Changed examples">
    <h4>What changed in the examples</h4>
    <p>These differ from the version this one is based on. Check that each change follows from what you asked.</p>
    {short ? <><ul>{examples.filter(({ kept }) => kept).map(item => <li key={item.id}>{overview(item)}</li>)}
      {removed > 0 && <li>{removed === 1 ? "1 earlier example is" : `${removed} earlier examples are`} no longer included.</li>}</ul>
      <details><summary>Every difference, value by value</summary>{details}</details></> : details}
  </section>;
}
// The empty and unchanged values say nothing about a step, so they wait behind “Show all values”.
const quiet = (value: unknown, name: string, words: ExampleWords) => blank(value) || !!own(words.unchanged?.[name], String(value))
  || value === false && isRecord(words.outcome?.[name]) && !Object.hasOwn(words.outcome[name], "false");
function MiniAppRows({ facts, words, all = true, differing = [] }: { facts: MiniAppFacts; words?: ExampleWords; all?: boolean; differing?: string[] }) {
  const rows = Object.entries(facts).flatMap(([field, value]): [string, unknown][] => words && isRecord(value) && Object.keys(value).length
    ? Object.entries(value).map(([part, item]) => [`${field}.${part}`, item]) : [[field, value]])
    .filter(([field, value]) => all || !words || differing.includes(field.split(".")[0]) || !quiet(value, field, words));
  return <dl>{rows.map(([field, value]) =>
    <div key={field}><dt>{fieldName(field, words)}</dt><dd>{factText(value, field, words)}</dd></div>)}</dl>;
}
// A step points to an earlier one by its name. People see its number.
function ExampleInputs({ args, actions, words, all }: { args: MiniAppFacts; actions: MiniAppBehavior["cases"][number]["actions"]; words?: ExampleWords; all: boolean }) {
  const { savedStep, ...entered } = args, [, id, made] = /^(.*?)(?:\.(child|followup))?$/s.exec(typeof savedStep === "string" && !actions.some(action => action.id === savedStep) ? savedStep : "") ?? [];
  const step = actions.findIndex(action => made === "followup" ? action.args.savedStep === id : action.id === (made ? id : savedStep)) + 1;
  if (!words?.outcome || !step) return <MiniAppRows facts={args} words={words} all={all} />;
  return <><p>Uses the task {made ? "the rule created in" : "from"} step {step}.</p><MiniAppRows facts={entered} words={words} all={all} /></>;
}
function ExampleDetails({ value: { cases, observations, outcomes, words, view }, label }: { value: MiniAppBehavior; label: string }) {
  const [everything, setEverything] = useState(false), all = everything || !words?.outcome;
  return <details open={!words?.outcome && outcomes?.some(({ status }) => status !== "PASS") || undefined}><summary>{label}</summary>
    {words?.outcome ? <p>{all ? "Every exact value in each example." : "Values such as “none” are left out."}{" "}
      <button type="button" onClick={() => setEverything(!everything)}>{all ? "Show fewer values" : "Show all values"}</button></p> : <p>Every exact value in each example.</p>}
    {cases.map((example, index) => <section key={example.id} aria-label={example.id}>
      <h4>{words?.outcome ? `Example ${index + 1}${outcomes?.[index] ? ` · ${outcomeLabel[outcomes[index].status] ?? outcomes[index].status}` : ""}`
        : `${example.id}${outcomes?.[index] ? ` · ${outcomes[index].status}` : ""}`}</h4>
      {example.collectionExpected && <div>
        <p>Expected display: {example.collectionExpected.hidden} hidden, {example.collectionExpected.belowCutoff} below the limit.</p>
        <ul>{example.collectionExpected.groups.map(({ id, matched, shown }, position) => <li key={id}>
          {view?.sections.find(section => section.id === id)?.label ?? own(words?.values.projectId, id) ?? `Example group ${position + 1}`}
          {`: ${shown.length} of ${matched} matches`}
          {shown.length > 0 && `, steps ${shown.map(step => example.actions.findIndex(action => action.id === step) + 1).join(", ")} in that order`}.
        </li>)}</ul>
      </div>}
      {Object.keys(example.initial).length > 0 && <MiniAppRows facts={example.initial} words={words} all={all} />}
      <ol>{example.actions.map((action, step) => {
        const observed = observations?.[index]?.[step], expected = example.expected[step].facts;
        const differing = observed?.facts ? Object.keys(expected).filter(name => !sameValue(expected[name], observed.facts![name])) : [];
        return <li key={action.id}><strong>{own(words?.operations, action.operation) ?? action.operation}</strong>{!words?.outcome && ` · ${action.id}`}
          <ExampleInputs args={action.args} actions={example.actions} words={words} all={all} />
          <p>Expected</p><MiniAppRows facts={expected} words={words} all={all} differing={differing} />
          {observed && (observed.state !== "KNOWN" || !observed.facts ? <><p>Observed</p><p>Could not verify this step.</p></>
             : !differing.length && !view ? <p>Observed the same.</p> : <><p>Observed</p><MiniAppRows facts={observed.facts} words={words} all={all} differing={differing} /></>)}
        </li>;
      })}</ol>
    </section>)}
  </details>;
}

function Proposal({ value, checked, exampleLabel = checked ? "Checked examples" : "Expected examples · Not checked", personal, summary, heading, earlier, nativeTaskRules }: {
  value: Behavior; checked?: Review["checked"]; exampleLabel?: string; personal?: boolean; summary?: boolean; heading?: string; earlier?: Earlier | null;
  nativeTaskRules?: boolean;
}) {
  if ("miniApp" in value) {
    const { agreement, programs, cases, observations, outcomes, review, view } = value.miniApp, described = !!review?.rules.length;
    const { settings, words } = value.miniApp;
    const excludedProjects = settings?.excludedProjects.join(", ") || "None";
    const sectionWords = (exact: boolean) => view && words ? { ...words, values: { ...words.values,
      [view.sectionField]: Object.fromEntries(view.sections.map(({ id, label }) => [id, exact ? `${label} (${id})` : label])),
      ...(!exact && { status: { OPEN: "open", COMPLETED: "completed" } }),
    } } : words;
    const examples = { ...value.miniApp, words: sectionWords(true) };
    const shortWords = sectionWords(false);
    const summaryText = <><ul>{agreement.outcomes.map((outcome, index) => <li key={index}>{outcome}</li>)}</ul>
      {agreement.exclusions.length > 0 && <><h4>Outside this rule</h4>
        <ul>{agreement.exclusions.map((exclusion, index) => <li key={index}>{exclusion}</li>)}</ul></>}</>;
     const assistantSummary = <>
       <h4>The assistant’s summary</h4>
       <p className="muted">Daymark reads the description above from the rule itself.</p>{summaryText}
    </>;
    return <>
       {described && !summary && !view && <ExampleGaps review={review} nativeTaskRules={nativeTaskRules} />}
       {described && value.miniApp.comparison !== undefined && <RuleChanges value={value.miniApp} earlier={earlier} />}
        {described ? <MiniAppRules review={review} title={heading} bare={summary} changed={!summary && !!compare(value.miniApp, earlier)} view={view} criteria={settings?.criteria} />
           : view ? <><p>The current rule description is unavailable.</p><ReviewSections view={view} criteria={settings?.criteria} /></>
             : <><h4>Assistant’s interpretation</h4>{summaryText}</>}
        {settings && <p>Excluded projects: {excludedProjects}</p>}
       {!!review?.dependencies?.length && <section aria-label="How the rules work together">
         <h4>How the rules work together</h4>
         {review.dependencies.map(({ outcome, mode, hooks, links }) => <div key={outcome}>
            <div>{replyText(agreement.outcomes[outcome - 1])}</div>
            {mode === "independent" && hooks.length > 1 && <p>Each of these rules runs on its own.</p>}
            {links.map(({ declaration, display = declaration, example }, index) => <ul key={index}>
              <li>{closed(display.fact)} {closed(display.sameObject)}</li>
              <li>Applies when: {closed(display.condition)} Timing: {closed(display.holds)}</li>
              {display.otherwise && <li>Otherwise: {closed(display.otherwise)}</li>}
             <li>Shown in Example {cases.findIndex(({ id }) => id === example) + 1}.</li>
           </ul>)}
         </div>)}
       </section>}
      {described && (summary || view) && <ExampleGaps review={review} nativeTaskRules={nativeTaskRules} />}
       {described && summary && !view && <MoreRow title="More about this rule" hint="What happens if something goes wrong, and the assistant’s own summary">
          <RuleLimits rules={review.rules} />
           {assistantSummary}</MoreRow>}
      {!summary && <>
        {shortWords?.outcome ? <section className="studio-examples" aria-label="Examples in short">
          <h4>{cases.length === 1 ? "Example" : "Examples"} <span className="state-badge">{outcomes ? outcomes.every(item => item.status === "PASS") ? "All matched" : miniAppCheckLabel(value.miniApp) : exampleLabel === "Expected examples · Not checked" ? "Not checked yet" : exampleLabel.replace("Expected examples · ", "")}</span></h4>
          <p className="muted">{outcomes ? "What happened when Daymark ran the rule." : "What should happen, step by step."}</p>
           <ShortExamples cases={cases} outcomes={outcomes} observations={observations} words={shortWords} changes={review?.examples} view={view} />
         </section> : <ExampleDetails value={examples} label={outcomes ? miniAppCheckLabel(value.miniApp) : exampleLabel} />}
         {described && !view && <MoreRow title="More about this rule" hint="What happens if something goes wrong, and the assistant’s own summary">
          <RuleLimits rules={review.rules} />
           {assistantSummary}</MoreRow>}
         <MoreRow title="Technical details" hint="Every exact value in the examples, and the rule’s code">
           {view && <><ReviewSections view={view} criteria={settings?.criteria} exact />
             {review?.rules.map(rule => <RuleReturns key={rule.entrypoint} rule={rule} />)}</>}
           {!!review?.examples?.length && <ChangedExamples examples={review.examples} cases={cases} words={value.miniApp.words} />}
           {words?.outcome && <ExampleDetails value={examples} label="Every value in the examples" />}
          {words?.outcome && <><h5>Names used in the examples</h5>
            <ul>{cases.map((example, index) => <li key={example.id}>Example {index + 1} is {example.id}. Its steps are {example.actions.map(action => action.id).join(", ")}.</li>)}</ul></>}
          {programs.map(program => <section key={program.entrypoint} aria-label={program.entrypoint}>
            <h5>Program {program.entrypoint}</h5>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{program.source}</pre>
          </section>)}</MoreRow>
      </>}
    </>;
  }
  if ("stages" in value) {
    const hooks = value.stageHooks ?? ["TaskBeforeCreate", "TaskCreated", "TaskCompleted"];
    const labels: Record<string, string> = { TaskBeforeCreate: "Before save", TaskCreated: "After save", TaskBeforeComplete: "Before completion", TaskCompleted: "After completion" };
    return <>
    {hooks.length > 1 && <p>These rules turn on together.{personal && " New tasks keep the revision they start with."}</p>}
    {hooks.some(hook => hook === "TaskCreated" || hook === "TaskCompleted") && <p>{personal
      ? "A follow-up does not trigger another rule when it is created. If you later complete it, the standalone completion rule in use then can run."
      : "Tasks created by this rule do not start another workflow."}
      {hooks.includes("TaskBeforeCreate") && " They use this revision’s save check."}</p>}
    {value.stages.map((stage, i) => <section key={hooks[i]} aria-label={labels[hooks[i]]}>
      <Proposal value={stage} checked={checked?.[i] as Check[] | undefined} exampleLabel={exampleLabel} summary={summary} />
    </section>)}
  </>;
  }
  const labels = ruleLabels(value), { projectLabel } = labels;
  const observed = checked as Check[] | null | undefined;
  if ("gate" in value) {
    const { when, linked, message, examples } = value.gate;
    const linkedLabel: Record<string, string> = { MISSING: "missing", OPEN: "open", COMPLETED: "completed" };
    function gateLeaf(c: GateLeaf): React.ReactNode {
      if (c.field === "linkedStatus") return `the verified linked task is ${linkedLabel[String(c.value)]}`;
      if (c.field === "hasNotes") return "the original has notes";
      if (c.field === "hasDueDate") return "the original has a due date";
      if (c.field === "project" && c.value === null) return "the project is outside this rule’s scope (never matches)";
      const label: Record<string, string> = { title: "the exact title is", priority: "priority is", tag: "the original has exact tag", project: "the project is" };
      return <>{label[c.field]} <ExactTitle value={String(c.value)} /></>;
    }
    const result = (decision: Decision) => decision.decision === "ALLOW" ? "Allow normal completion." : <>Keep the task open. <ExactTitle value={decision.message} /></>;
    return <>
      <p><strong>Before completing the original task</strong></p>
      <p>Keep the task open when {groupedCondition(when, gateLeaf)}. Show <ExactTitle value={message} />. Otherwise allow normal completion.</p>
      {linked && <p>Only the linked task from this original’s verified after-save receipt counts. If Daymark cannot verify it, the original stays open.</p>}
      {!summary && <details><summary>{exampleLabel}</summary>
        <ol>{examples.map((c, i) => <li key={i}><ExactTitle value={c.title} /> · {c.priority} priority · {c.hasNotes ? "Has notes" : "No notes"} · {c.hasDueDate ? "Has a due date" : "No due date"}
          {c.tags.length > 0 && <p>Tags: {c.tags.map((tag, j) => <span key={tag}>{j > 0 && ", "}<ExactTitle value={tag} /></span>)}.</p>}
          {c.linkedStatus && <p>Verified linked task: {linkedLabel[c.linkedStatus]}.</p>}
          <p>Expected: {result(c.expect)}</p>
          {observed && <p>In the isolated example: {observed[i]?.known ? result(observed[i].task as Decision) : "The decision could not be verified."}</p>}
        </li>)}</ol>
      </details>}
    </>;
  }
  if ("guard" in value) {
     const { team, bundle, message, conditions, when, examples } = value.guard;
     const decision = (result: TaskResult | Decision | null) => !result || !("decision" in result) ? "The decision could not be verified."
       : result.decision === "ALLOW" ? "Allow normal save checks to continue." : <>Do not save. <ExactTitle value={result.message} /></>;
     const guardCondition = (c: typeof conditions[number]) => c.taskId ? referenceCondition(c, labels)
       : c.field === "tag" ? <>{c.negated ? "Does not have exact tag" : "Has exact tag"} <ExactTitle value={c.value} /></>
       : c.field === "projectId" ? <>Project: {projectLabel(c.value, c.projectRef)}</>
       : c.field === "openMatch" ? <>An open task has the exact title <ExactTitle value={c.value} /> in {c.lookupProject
         ? projectLabel(c.lookupProject.name, c.lookupProject.ref) : "this project"}</>
       : c.field === "tagCount" ? `More than ${c.value} distinct tags`
       : c.field === "priority" ? `Priority: ${c.value}`
       : c.field === "hasNotes" ? c.value ? "Has notes" : "Has no notes"
       : c.value ? "Has a due date" : "Has no due date";
    return <>
      <p><strong>Before saving a new task</strong></p>
      <p>{bundle ? "Checks new tasks people start and tasks generated by this admitted revision."
        : team ? "Checks new tasks people start in this Team project. It does not check tasks generated by earlier pinned rules."
        : "Checks your new Personal tasks, including tasks created by rules that support before-save checks."}</p>
       {when ? <p aria-label="Grouped conditions">Do not save when {groupedCondition(when, index => guardCondition(conditions[index]))}.
         Show <ExactTitle value={message} />.</p> : <>
         <ul aria-label="All conditions must match">{conditions.map((c, i) => <li key={i}>{guardCondition(c)}{!c.taskId && "."}</li>)}</ul>
         <p>If all conditions match, do not save. Show <ExactTitle value={message} />.</p>
       </>}
      <p>If they do not match, normal save checks still apply. If Daymark cannot check the rule, it does not save the task.</p>
      {!summary && <details><summary>{exampleLabel}</summary>
        <ol>{examples.map((c, i) => <li key={i}>
          {projectLabel(c.project, c.projectRef)} · {c.priority} priority · {c.hasNotes ? "Has notes" : "No notes"} · {c.hasDueDate ? "Has a due date" : "No due date"}
          <p>{c.tags.length ? <>Tags: {c.tags.map((tag, j) => <span key={tag}>{j > 0 && ", "}<ExactTitle value={tag} /></span>)}.</> : "No tags."}</p>
          {c.openTitles && <p>Already open in this project: {c.openTitles.length ? c.openTitles.map((title, j) =>
            <span key={title}>{j > 0 && ", "}<ExactTitle value={title} /></span>) : "None"}.</p>}
          {readExamples(c, labels)}
          <p>Expected: {decision(c.expect)}</p>
          {observed && <p>In the isolated example: {decision(observed[i]?.known ? observed[i].task : null)}</p>}
        </li>)}</ol>
      </details>}
      {labels.details}
    </>;
  }
  const { title, due, sourceDue, sourceTag } = value, update = !!(value.sourcePriority || sourceDue || sourceTag);
  const source = value.afterCreate ? "newly saved task" : "completed task";
  const moment = value.afterCreate ? "creation" : "completion";
  const combinedUpdate = value.createdUpdate || value.completedUpdate;
  const showStartingDue = combinedUpdate || sourceDue || value.conditions.some(c => c.field === "dueAbsent" || c.field === "duePresence");
  const titleText = title?.kind === "literal" ? <ExactTitle value={title.value!} /> : <>
    {title?.prefix && <><ExactTitle value={title.prefix} />{" + "}</>}the {source}’s title
    {title?.suffix && <>{" + "}<ExactTitle value={title.suffix} /></>}
  </>;
  return <>
    <p><strong>{value.afterCreate ? "After a new task is saved" : "After a task is completed"}</strong></p>
    {value.when ? <p aria-label="Grouped conditions">When {groupedCondition(value.when, index => condition(value.conditions[index], source, labels))}</p>
      : value.conditions.length > 0 && <ul aria-label="All conditions must match">{value.conditions.map((c, i) => <li key={i}>{condition(c, source, labels)}</li>)}</ul>}
    {combinedUpdate ? <>
      <p>Update the {source} once. Leave its other fields as they are.</p>
      {value.conditions.some(c => c.lookupProject) && <p>The lookup checks for an open title. Only the triggering task can change.</p>}
      <ul>
        {value.sourcePriority && <li>Set priority to {value.sourcePriority}.</li>}
        {sourceTag && <li>Add tag <ExactTitle value={sourceTag} />. Keep existing tags in order and do not add a duplicate.</li>}
        {sourceDue && <li>{sourceDue.kind === "clear" ? "Clear the due date."
          : sourceDue.kind === "eventOffset" ? `Set the due date ${elapsedTime(sourceDue.seconds!)} ${sourceDue.seconds! < 0 ? "before" : "after"} ${moment}.`
          : `Set the due date to ${offerTime(sourceDue.value!)}.`}</li>}
      </ul>
      <p>{value.afterCreate ? "If the task was edited or completed after saving, do not update it."
        : "If the task was edited after completion, do not update it."} {sourceTag && "If the tag cannot be added, make none of these changes."}</p>
      {value.conditions.length > 0 && <p>If the conditions do not match or cannot be checked, do not update the task.</p>}
    </> : update ? <>
      <p>{sourceTag ? <>Add tag <ExactTitle value={sourceTag} /> to the completed task.</>
        : sourceDue?.kind === "clear" ? "Clear the completed task’s due date."
        : sourceDue?.kind === "eventOffset" ? `Set the completed task’s due date ${elapsedTime(sourceDue.seconds!)} ${sourceDue.seconds! < 0 ? "before" : "after"} completion.`
        : sourceDue ? `Set the completed task’s due date to ${offerTime(sourceDue.value!)}.`
        : `Set the completed task’s priority to ${value.sourcePriority}.`} Keep its other fields as they are.</p>
      <p>{sourceTag ? "Keep the existing tags in order. If the tag is already present, leave the list unchanged. If the task already has eight different tags, do not add another."
        : `If the ${sourceDue ? "due date" : "priority"} already matches, leave it unchanged.`} If the task was edited after completion, do not update it.</p>
      {value.conditions.length > 0 && <p>If the conditions do not match or cannot be checked, do not update the task.</p>}
    </> : !title ? <p>{value.readsCompletedTask && `Read the ${source}. If it cannot be read, the rule cannot finish. `}Do not create or change any task.</p> : <>
    <p>Create one task in {value.destination ? projectLabel(value.destination.name, value.destination.ref) : "the same project"} with {titleText} as its title.</p>
    {value.fields && <p><CreationFields {...value.fields} source={source} /></p>}
    <p>{!due ? "No due date." : due.kind === "eventOffset" ? `Due ${elapsedTime(due.seconds!)} ${due.seconds! < 0 ? "before" : "after"} ${moment}.`
      : due.kind === "literal" ? `Due ${offerTime(due.value!)}.` : `Copy the ${source}’s due date.`}
      {" "}{value.linked ? `Link it to the ${source}.` : "Do not link it."}{" "}
      {value.assignee ? `Assign it to ${value.assignee}.` : "Leave it unassigned."}</p>
    {value.conditions.length > 0 && <p>{value.conditions.some(c => c.field === "duePresence")
      ? "If the conditions do not match or the triggering task cannot be read, create nothing."
      : "If the conditions do not match, create nothing."}</p>}
    {value.conditions.some(c => c.field === "noOpenMatch" || value.when && c.field === "openMatch")
      && <p>If Daymark cannot verify the lookup, it does not create the task. This is not a uniqueness guarantee.</p>}
    <p>Daymark still checks task permissions and save rules. {value.afterCreate ? "An earlier save" : "An earlier completion"} will not run again.</p>
    </>}
    {!summary && <details><summary>{exampleLabel}</summary>
      <ol>{value.examples.map((example, i) => {
        // The isolated checker seeds omitted due dates at completion time for updates only.
        const startingDue = example.sourceDueAt === undefined ? update ? example.occurredAt : null : example.sourceDueAt;
        return <li key={i}>
          <strong><ExactTitle value={example.title} quoted={false} /></strong> · {example.tags.length ? sourceTag
            ? example.tags.map((tag, i) => <span key={tag}>{i > 0 && ", "}<ExactTitle value={tag} /></span>) : example.tags.join(", ") : "No tags"}
          {example.priority && ` · ${example.priority} priority`}
          {example.project !== undefined && <> · {projectLabel(example.project, example.projectRef)}</>}
          {showStartingDue && ` · ${startingDue === null ? "No due date" : `Due ${startingDue.replace("T", " ").replace(/Z$/, " UTC")}`}`}
          {" · "}{offerTime(example.occurredAt)}
          {example.openTitles && value.afterCreate && <p>The newly saved task also counts as open in this example.</p>}
          {example.openTitles && <p>{value.afterCreate ? "Other open tasks in this project:" : "Already open in this project:"} {example.openTitles.length ? example.openTitles.map((title, i) =>
            <span key={title}>{i > 0 && ", "}<ExactTitle value={title} /></span>) : "None"}.</p>}
          {readExamples(example, labels)}
          {example.openProjects && value.afterCreate && <p>The newly saved task counts as open only in its own project.</p>}
          <p>Expected: {taskResult(example.expected, example, update, source, projectLabel)}</p>
          {observed && <p>In the isolated example: {observed[i]?.known ? taskResult(observed[i].task, example, update, source, projectLabel) : "The effect could not be verified."}</p>}
        </li>;
      })}</ol>
    </details>}
    {labels.details}
  </>;
}
const confirmationText: Record<string, string> = {
  PREPARING: "Saving and checking the confirmed offer…", UNSAVED: "No draft was saved.",
  SAVED_UNCHECKED: "Draft saved. Example checks are unavailable.", CHECK_FAILED: "Draft saved. The examples did not pass.",
  CHECK_INCONCLUSIVE: "Draft saved. Some example outcomes could not be verified.",
  UNKNOWN: "Daymark could not verify whether a draft was saved. Check saved work. Do not confirm again.",
};
// The strip above the message box names the current step; the pending reply lists them all.
const waiting = { WRITING: ["Thinking and writing…", "The assistant thinks and writes"], CHECKING: ["Checking the rules…", "Daymark checks any rules and tries their examples"],
  FIXING: ["Making a correction…", "The assistant makes the correction Daymark asked for"], RECHECKING: ["Checking again…", "Daymark checks again"] } as const;
const waitingSteps = Object.keys(waiting) as (keyof typeof waiting)[];
function PendingReply({ step, elapsedMs, paused }: NonNullable<Conversation["progress"]> & { paused: boolean }) {
  const current = waitingSteps.indexOf(step);
  return <article className="rs-message rs-assistant shared-waiting" aria-label="Reply in progress">
    <strong>Daymark assistant</strong>
    <ol>{waitingSteps.slice(0, current > 1 ? 4 : 2).map((name, index) => <li key={name} aria-current={index === current ? "step" : undefined}
      className={index < current ? "done" : index === current ? paused ? "current" : "current moving" : undefined}>
      {waiting[name][1]}{index < current && <span className="sr-only"> (done)</span>}</li>)}</ol>
    <p>{paused ? "This may be out of date." : elapsedMs < 90_000 ? "Several rules can take a minute or more."
      : "Still running. The assistant gets at most 3 minutes for each try."} You can leave this page and come back.</p>
  </article>;
}
const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
// Each one uses only task facts and actions Daymark offers. Choosing one fills the message box; nothing is sent.
const suggestions = {
  taskView: taskViewExamples,
  personal: ["When I complete a task tagged client, add a task called Send thank-you note.",
    "Don’t let me save a high priority task without a due date.", "When I add a task tagged urgent, make it high priority."],
  team: ["When someone adds a task tagged loan, add a linked task called Return check and keep the original open until it is done.",
    "Don’t save a task tagged safety without notes.", "When someone adds a task tagged urgent, make it high priority."],
};
export function Suggestions({ team, taskView, choose }: { team?: boolean; taskView?: boolean; choose?: (text: string) => void }) {
  return <div className="customization-ideas"><p>For example:</p>
    <ul>{suggestions[taskView ? "taskView" : team ? "team" : "personal"].map(text => <li key={text}>{choose
      ? <button type="button" className="quiet-button" onClick={() => choose(text)}>{text}</button> : `“${text}”`}</li>)}</ul></div>;
}
const running = (conversation?: Conversation | null) => conversation?.status === "RUNNING" || conversation?.status === "CANCELLING";
// Asking again cannot help when Daymark refuses the read. A conflict, a limit or a server fault can pass.
const refused = (failure: unknown) => failure instanceof Error && "status" in failure &&
  Number(failure.status) >= 400 && Number(failure.status) < 500 && ![408, 409, 429].includes(Number(failure.status));
const terminalConfirm = (result?: ConfirmResult) =>
  !!result && ["UNSAVED", "SAVED_UNCHECKED", "CHECK_FAILED", "CHECK_INCONCLUSIVE", "CHECKED"].includes(result.status);
function OrderedExamples({ examples }: { examples?: OrderedExample[] }) {
  if (!examples?.length) return null;
  return examples.map(({ name, actions }, index) => {
    const titles = new Map<string, string>();
    for (const action of actions) {
      if (action.op === "create" && action.title) titles.set(action.ref, `original “${action.title}”`);
      if (action.effect?.kind === "create") titles.set(`${action.ref}.${action.op === "create" ? "child" : "followup"}`,
        `${action.effect.linked ? "linked task" : "follow-up"} “${action.effect.title}” for ${titles.get(action.ref)}`);
    }
    return <details key={index} aria-label="Ordered example">
    <summary>{name} · Ordered example</summary>
    <ol>{actions.map((action, step) => <li key={step}>
      {action.op === "create" ? <>{action.person?.name} ({action.person?.role === "ADMIN" ? "admin" : "member"}) adds “{action.title}”{!action.effect && ` (${action.ref})`}.
        {action.priority && ` Priority: ${action.priority}.`}
        {!!action.tags?.length && ` Tags: ${action.tags.join(", ")}.`}
        {action.notes && ` Notes: ${action.notes}.`}
        {" "}Due: {action.dueAt ? offerTime(action.dueAt) : "none"}. Expected: {action.expect.status === "not-created" ? "task not saved" : "open"}.
        {action.occurredAt && ` Example save time: ${offerTime(action.occurredAt)}.`}
        {" "}{action.expect.message}</>
        : action.op === "dispatch" ? <>Run the {action.hook === "TaskCompleted" ? "after-completion" : "after-save"} rule for {action.ref}.
          {" "}Expected: {action.expect.childTitle ? `create “${action.expect.childTitle}”${action.expect.childAssigneeId ? ` for ${action.expect.childAssigneeId}` : ""}`
            : action.expect.changed === true ? "task updated" : action.expect.changed === false ? "task already matches; no changes"
            : action.expect.reportStatus === "NO_OP" ? "no action"
            : action.expect.reportStatus?.toLowerCase()}.</>
        : <>{action.person?.name} ({action.person?.role === "ADMIN" ? "admin" : "member"}) tries to complete {titles.get(action.ref) ?? action.ref}. Expected: {
          action.expect.statusCode === 403 ? "permission refused" : action.expect.statusCode === 503 ? "check unavailable"
            : action.expect.statusCode === 422 ? "blocked by the rule" : "completed"}. {action.expect.message}</>}
      {action.effect?.kind === "none" && " No further task changes."}
      {action.effect?.kind === "create" && <> Create {action.effect.linked ? "linked task" : "follow-up"} “{action.effect.title}”
        {action.effect.assigneeId && ` for ${action.effect.assigneeId}`} in this project. Priority: {action.effect.priority}.
        {action.effect.notes && ` Notes: ${action.effect.notes}.`}
        {action.effect.tags.length > 0 && ` Tags: ${action.effect.tags.join(", ")}.`}
        {" "}Due: {action.effect.dueAt ? offerTime(action.effect.dueAt) : "none"}.</>}
      {action.effect?.kind === "update" && <> {action.effect.fields.priority && `Set priority to ${action.effect.fields.priority}. `}
        {action.effect.fields.tags && `Set tags to ${action.effect.fields.tags.join(", ") || "none"}. `}
        {action.effect.fields.dueAt !== undefined && (action.effect.fields.dueAt ? `Set due date to ${offerTime(action.effect.fields.dueAt)}.` : "Clear the due date.")}
        {!Object.keys(action.effect.fields).length && "The task already matches; no fields change."}</>}
    </li>)}</ol>
  </details>;
  });
}

function TeamExampleCoverage({ behavior, ordered, saved = false, eligible }: {
  behavior: Behavior; ordered: boolean; saved?: boolean; eligible?: boolean;
}) {
  if (!("stages" in behavior) || behavior.stages.length < 2) return null;
  if (!ordered) return <p>Per-hook examples only. They check each part separately. No whole-sequence check.</p>;
  return <p>{saved ? eligible ? "Whole sequence checked." : "Whole-sequence check did not qualify."
    : "Whole-sequence check planned."} The ordered examples cover how the parts work together.</p>;
}

const sameOfferAvailable = (conversation: Conversation, { runId, expectedVersion, offerDigest }: ConfirmInput) =>
  conversation.runId === runId && conversation.version === expectedVersion && conversation.canConfirm &&
  conversation.confirmation === null && conversation.offer?.digest === offerDigest;
const sameOfferAfterRejection = "Confirmation was not accepted. The same offer is still available.";
const confirms = ({ messages }: Page, pending: PendingConfirm) => messages.some(message =>
  message.role === "host" && message.id === `${pending.runId}-confirm` &&
  message.receipt?.offerDigest === pending.offerDigest && terminalConfirm(message.receipt));
const hasConfirmReceipt = (conversation: Conversation) => conversation.messages.some(message =>
  message.role === "host" && message.id === `${conversation.runId}-confirm` && terminalConfirm(message.receipt));
const teamScope = "The rule in use applies only to new tasks people add. Existing tasks keep the rule they started with.";
function behaviorLabel(behavior: Behavior) {
  // Only Daymark's own review names a rule. The assistant's words stay under its summary.
  if ("miniApp" in behavior) return behavior.miniApp.view ? "Task view" : behavior.miniApp.name ?? "Automation rule";
  const stages = "stages" in behavior ? behavior.stages : [behavior];
  const labels = stages.flatMap(stage => {
    if ("gate" in stage) return [stage.gate.linked ? "Check linked task before completion" : "Check before completion"];
    if ("guard" in stage) return ["Check before saving"];
    if ("stages" in stage || "miniApp" in stage) return [];
    if (stage.title) return [stage.title.kind === "literal" ? `Create “${stage.title.value}”` : "Create a follow-up task"];
    if (stage.sourcePriority || stage.sourceDue || stage.sourceTag) return [stage.afterCreate ? "Update task after saving" : "Update task after completion"];
    return [stage.afterCreate ? "Check task after saving" : "Check task after completion"];
  });
  return [...new Set(labels)].join(" · ");
}
const paneTitle = (label: string) => label.split(" · ").length > 1 ? "Team rule" : label;
const personalLabel = (review: Review, behavior: Behavior) =>
  "miniApp" in behavior && behavior.miniApp.view ? "Task view" :
    !review.unnamed && review.name.trim() ? review.name : behaviorLabel(behavior);
export function TeamActiveRule({ active }: { active: ActiveTeam | null }) {
  const generic = active?.status === "on" && active.behavior && "miniApp" in active.behavior;
  const stages = active?.status === "on" && active.behavior ? "stages" in active.behavior ? active.behavior.stages : [active.behavior] : [];
  const creation = stages.find(stage => "title" in stage && stage.title?.kind === "literal");
  const name = creation && "title" in creation ? creation.title?.value
    : stages.some(stage => "gate" in stage) ? "Task completion rule"
      : stages.some(stage => "guard" in stage) ? "Task save rule" : "Task workflow";
  return <section className="customization-empty customization-rule" aria-label="What’s in use">
    <div className="customization-title"><h2>{active?.status === "on" && active.label ? active.label : "Team rule"}</h2>{active?.status === "on" && <span className="state-badge in-use">In use</span>}</div>
    {active?.status === "on" ? <>
      {!active.label && !generic && <h3>{name}</h3>}
      {!generic && <p>{teamScope}</p>}
      {active.behavior && <Proposal value={active.behavior} heading={active.label ?? behaviorLabel(active.behavior)} summary />}
    </> : <p>{active?.status === "off" ? active.neutral ? "No rule is in use." : "No rule is on for new tasks."
      : "The current rule could not be verified."}</p>}
  </section>;
}

export default function SharedCompletionStudio(props: StudioProps) {
  return props.teamControls || props.loadTaskView ? <ScopedDiscussions {...props} /> : <Discussion {...props} />;
}

function ScopedDiscussions(props: StudioProps) {
  const { target, request, draftScope, back, backLabel = "Back to Customizations" } = props;
  const path = studioPath(target), legacyKey = studioDraftKey(draftScope, target);
  const selectionKey = legacyKey && `${legacyKey}:discussion`;
  const legacyConfirmKey = legacyKey && `${legacyKey}:confirm`;
  const selectedDraft = `${path}:selected`;
  const [legacyMarker, setLegacyMarker] = useState(() => tabValue(legacyConfirmKey));
  const [legacyRead, setLegacyRead] = useState<"reading" | "unavailable" | null>(null);
  const legacyPending = readConfirmMarker(legacyMarker, target);
  const recovery = useRef<AbortController | null>(null);
  const [selected, setSelected] = useState<string | null>(() => {
    const id = tabValue(selectionKey) ?? props.drafts.get(selectedDraft);
    return discussionIdValid(id) ? id : null;
  });
  const [archived, setArchived] = useState<string | null>(null);
  const [initialError, setInitialError] = useState(false);
  const selecting = useRef(false);
  const [selectionError, setSelectionError] = useState(false);
  const initial = useRef<Snapshot | null>(null);
  const submitted = useRef<string | null>(null);
  const firstVersion = useRef<{ pane: "live" | "draft"; id: string } | undefined>(undefined);
  const bootstrapRequest = useRef(request); bootstrapRequest.current = request;
  function stopLegacyRead() {
    recovery.current?.abort();
    recovery.current = null;
    setLegacyRead(null);
  }
  function select(id: string, snapshot: Snapshot | null = null) {
    stopLegacyRead();
    initial.current = snapshot;
    storeTab(selectionKey, id);
    props.drafts.set(selectedDraft, id);
    setSelected(id);
    setArchived(null);
  }
  async function selectCurrent(id: string) {
    if (selecting.current) return;
    selecting.current = true;
    try {
      await request(`${path}/current-discussion?discussion=${encodeURIComponent(id)}`, "POST", {});
      select(id);
      setSelectionError(false);
    } catch { setSelectionError(true); }
    finally { selecting.current = false; }
  }
  // Where the person was in the current discussion before opening an earlier one.
  const place = useRef<Place | undefined>(undefined);
  useEffect(() => () => recovery.current?.abort(), []);
  async function recoverLegacyConfirm() {
    if (!legacyPending || recovery.current) return;
    const controller = new AbortController();
    recovery.current = controller;
    setLegacyRead("reading");
    const { runId, expectedVersion, offerDigest } = legacyPending;
    const params = new URLSearchParams({ runId, expectedVersion: String(expectedVersion), offerDigest });
    if (legacyPending.rejected === true) params.set("rejected", "true");
    try {
      const snapshot = await bootstrapRequest.current<Snapshot>(`${path}/discussions/confirmation?${params}`, "GET", undefined, controller.signal);
      if (controller.signal.aborted) return;
      const { recoveredConfirm: found, conversation } = snapshot;
      if (!conversation || conversation.version < expectedVersion || conversation.version === expectedVersion && conversation.runId !== runId
        || found?.runId !== runId || found.expectedVersion !== expectedVersion
        || (found.receipt === null ? legacyPending.rejected !== true || !sameOfferAvailable(conversation, legacyPending)
          : found.receipt.offerDigest !== offerDigest || !terminalConfirm(found.receipt))
        || tabValue(legacyConfirmKey) !== legacyMarker) {
        setLegacyRead("unavailable");
        return;
      }
      storeTab(legacyConfirmKey, null);
      setLegacyMarker(null);
      select(conversation.id, snapshot);
    } catch { if (!controller.signal.aborted) setLegacyRead("unavailable"); }
    finally { if (recovery.current === controller) recovery.current = null; }
  }
  useEffect(() => {
    if (selected) return;
    const controller = new AbortController();
    void bootstrapRequest.current<Snapshot>(path, "GET", undefined, controller.signal).then(snapshot => {
      if (controller.signal.aborted) return;
      select(snapshot.conversation?.id ?? "new", snapshot);
    }).catch(() => { if (!controller.signal.aborted) setInitialError(true); });
    return () => controller.abort();
  }, [path, selected]);
  if (!selected) return <section className="read-studio shared-completion-studio" aria-label="Customization Studio">
    <header className="rs-chat-head">
      <button type="button" className="quiet-button shared-studio-back" onClick={back}>{backLabel}</button>
      <h1>{props.loadTaskView ? "Task view" : "Customization Studio"}</h1>
      <p>{props.loadTaskView ? "Across all your Personal projects" : `${props.teamControls?.project.name} · Team admin`}</p>
    </header>
    {initialError ? <p role="alert">Studio is unavailable for this target.</p> : <p role="status">Reading Studio…</p>}
  </section>;
  const id = archived ?? selected;
  const recoveredRun = !archived ? initial.current?.recoveredConfirm?.runId : undefined;
  return <>{selectionError && <p role="alert">Could not open that discussion. Try again.</p>}
  <Discussion key={`${id}:${archived ? "history" : "current"}:${recoveredRun ?? ""}`} {...props} discussionId={id} archived={!!archived}
    legacyPending={legacyPending} legacyControl={!archived && legacyPending && <>
      <button type="button" disabled={legacyRead === "reading"} onClick={() => void recoverLegacyConfirm()}>Read earlier confirmation</button>
      {legacyRead === "unavailable" && <p role="alert">The earlier confirmation could not be verified. It has not been sent again.</p>}
    </>}
    initial={archived ? null : initial.current} place={archived ? undefined : place.current}
    submittedHere={!archived && submitted.current === id}
    firstVersion={!archived && submitted.current === id ? firstVersion.current : undefined}
    selectDiscussion={(id, snapshot, version) => {
      submitted.current = snapshot ? id : null;
      firstVersion.current = version;
      if (snapshot) select(id, snapshot);
      else void selectCurrent(id);
    }} viewDiscussion={(id, from) => {
      stopLegacyRead();
      if (!archived) place.current = { discussion: selected, ...from };
      initial.current = null;
      setArchived(id);
    }} returnToDiscussion={() => setArchived(null)} /></>;
}

type Anchor = { sequence: string; offset: number };
type Place = { discussion: string; view: string; anchor: Anchor | null };
function Discussion({ target, request, back, backLabel = "Back to Customizations", drafts, draftScope, teamControls, loadTaskView, taskViewApplied,
  discussionId, archived, place, initial = null, submittedHere = false, firstVersion, selectDiscussion, viewDiscussion, returnToDiscussion, legacyPending, legacyControl }: StudioProps & {
  discussionId?: string; archived?: boolean; initial?: Snapshot | null; submittedHere?: boolean;
  firstVersion?: { pane: "live" | "draft"; id: string };
  selectDiscussion?: (id: string, snapshot?: Snapshot, version?: { pane: "live" | "draft"; id: string }) => void;
  place?: Place; viewDiscussion?: (id: string, from: Omit<Place, "discussion">) => void; returnToDiscussion?: () => void;
  legacyPending?: PendingConfirm | null; legacyControl?: React.ReactNode;
}) {
  const path = studioPath(target);
  function endpoint(command = "", before?: number) {
    const query = new URLSearchParams();
    if (discussionId) query.set("discussion", discussionId);
    if (before !== undefined) query.set("before", String(before));
    return `${path}${command ? "/" + command : ""}${query.size ? "?" + query : ""}`;
  }
  const draftPath = endpoint(), draftKey = studioDraftKey(draftScope, discussionId ? `${target}:${discussionId}` : target);
  const unassignedTextKey = discussionId ? studioDraftKey(draftScope, target) : null;
  const confirmKey = draftKey && `${draftKey}:confirm`;
  const suggestionKey = draftKey && `${draftKey}:suggestion-decision`;
  const [suggestionOperation, setSuggestionOperation] = useState<SuggestionOperation | null>(() => {
    try {
      const value = JSON.parse(tabValue(suggestionKey) ?? "null");
      return value && typeof value.operationId === "string" && typeof value.offerDigest === "string"
        && typeof value.apply === "boolean" ? value : null;
    } catch { return null; }
  });
  const [preview, setPreview] = useState<{ exact: ConfirmInput; result: SuggestionPreview }>();
  const firstTurnKey = discussionId === "new" && draftKey ? `${draftKey}:operation` : null;
  const [firstTurn, setFirstTurn] = useState(() => tabValue(firstTurnKey));
  const [discussionList, setDiscussionList] = useState<Discussions | null>(null);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(initial), [text, setText] = useState(() => {
    if (drafts.has(draftPath)) return drafts.get(draftPath) ?? "";
    try { return draftKey ? (sessionStorage.getItem(draftKey) ?? "").slice(0, 8192) : ""; }
    catch { return ""; }
  });
  const [history, setHistory] = useState<Page | null>(null), [error, setError] = useState("");
  const [replyReadback, setReplyReadback] = useState<{ runId: string; checked: boolean } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState(() => readConfirmMarker(tabValue(confirmKey), target));
  const pendingRef = useRef(pendingConfirm);
  const [busy, setBusy] = useState(""), [atEnd, setAtEnd] = useState(true);
  const [discussionLease, setDiscussionLease] = useState<DiscussionLease>();
   const [decisionUnverified, setDecisionUnverified] = useState("");
  const [stopPending, setStopPending] = useState(false), [missedReads, setMissedReads] = useState(0), [unavailable, setUnavailable] = useState(false);
  const [readNotice, setReadNotice] = useState(""), [slow, setSlow] = useState(false);
  const decisionReadback = useRef<HTMLButtonElement>(null);
  const decisionResult = useRef<HTMLParagraphElement>(null);
  const decisionFocus = useRef<"readback" | "result" | null>(null);
  const moreSettings = useRef<HTMLElement>(null);
  const [setupOpen, setSetupOpen] = useState(false), [stopToken, setStopToken] = useState<string | null>(null);
  const [showControls, setShowControls] = useState(false);
  const [openedEarlierRule, setOpenedEarlierRule] = useState<string | null>(null);
  const [teamStopSlot, setTeamStopSlot] = useState<HTMLDivElement | null>(null);
  const [teamStopPending, setTeamStopPending] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null), setupInvoker = useRef<HTMLButtonElement>(null);
  const [setupFocus, setSetupFocus] = useState<{ invoker: HTMLButtonElement | null; refreshed: boolean }>();
  const list = useRef<HTMLDivElement>(null), follow = useRef(true), action = useRef(false);
  const scrollPosition = useRef(0);
  const proposalCard = useRef<HTMLElement>(null), savedCard = useRef<HTMLElement>(null);
  const savedHeading = useRef<HTMLHeadingElement>(null);
  const returned = !archived && place?.discussion === discussionId ? place : undefined, historyButton = useRef<HTMLButtonElement>(null);
  const anchor = useRef<Anchor | null>(returned?.anchor ?? null);
  const snapshotRef = useRef<Snapshot | null>(initial);
  const snapshotOrder = useRef({ issued: 0, applied: 0, teamGeneration: initial?.review.activeTeam?.generation ?? -1 });
  const requestRef = useRef(request); requestRef.current = request;
  const lifecycle = useRef<AbortController | null>(null);
  function rememberConfirm(value: PendingConfirm | null) {
    pendingRef.current = value;
    setPendingConfirm(value);
    try {
      if (confirmKey && value) sessionStorage.setItem(confirmKey, JSON.stringify(value));
      else if (confirmKey) sessionStorage.removeItem(confirmKey);
    } catch { /* Keep the exact confirmation in this view. */ }
  }
  function changeText(value: string) {
    drafts.set(draftPath, value || null);
    storeTab(draftKey, value);
    setText(value);
  }
  // Picking an example never replaces words the person typed.
  const canSuggest = !text.trim() || Object.values(suggestions).some(examples => examples.includes(text));
  function suggest(value: string) {
    if (!canSuggest || action.current) return;
    changeText(value);
    document.getElementById("studio-message")?.focus();
  }
  function rememberFirstTurn(value: string | null) {
    storeTab(firstTurnKey, value);
    setFirstTurn(value);
  }
  const conversation = snapshot?.conversation, review = snapshot?.review;
  const legacyMatches = !!legacyPending && legacyPending.runId === conversation?.runId &&
    legacyPending.expectedVersion === conversation.version && legacyPending.offerDigest === conversation.offer?.digest;
  const uncertain = pendingConfirm?.target === target;
  const legacyTaskViewPending = !!loadTaskView && !!legacyPending;
  const teamRuleOn = !!teamControls && review?.on;
  useEffect(() => { if (teamRuleOn) setShowControls(true); }, [teamRuleOn]);
  const confirmation = conversation?.confirmation;
  const confirmationPending = confirmation && ["PREPARING", "UNKNOWN"].includes(confirmation.status);
  const confirmationNeedsAttention = confirmationPending || confirmation?.status === "UNSAVED";
  const failedTeamOffer = review?.scope === "TEAM" && review.behavior && !uncertain &&
    conversation?.status === "BLOCKED" && conversation.code === "SHARED_OFFER_INVALID" && !conversation.confirmation;
  const pendingOffer = conversation?.offer, historyOffer = conversation?.unsavedHistoryOffer;
  const exactPreview = preview && preview.exact.runId === conversation?.runId
    && preview.exact.expectedVersion === conversation?.version && preview.exact.offerDigest === pendingOffer?.digest ? preview : undefined;
  const nativeTaskRules = snapshot?.availability.tasks === true && !loadTaskView;
  const missingExamples = exactPreview && !exactPreview.result.eligible && !exactPreview.result.token
    && exactPreview.result.outcomes.length > 0 && exactPreview.result.outcomes.every(({ status }) => status === "PASS")
    && pendingOffer && "miniApp" in pendingOffer && pendingOffer.miniApp.review?.gaps?.some(gap => gap.checked || nativeTaskRules && gap.kind === "handler")
    ? { atLimit: pendingOffer.miniApp.cases.length >= exampleLimit,
        untestedErrors: nativeTaskRules && pendingOffer.miniApp.review.gaps.some(gap => gap.kind === "handler") } : null;
  const previewResults = exactPreview?.result.results;
  const loadPreviewResults = useCallback(async () => {
    if (!previewResults) throw new Error("Preview unavailable");
    return previewResults;
  }, [previewResults]);
  const recoveryDigest = historyOffer?.recoveryDigest;
  const canPrepareAgain = !archived && !uncertain && !legacyPending && !!recoveryDigest;
  const recoveredSaved = snapshot?.recoveredSavedOffer;
  const presentedOffer = recoveredSaved ? null : pendingOffer ?? historyOffer?.behavior;
  const proposalExamples = pendingOffer?.orderedExamples ?? historyOffer?.orderedExamples;
  const offered = pendingOffer?.messageId ?? pendingOffer?.digest ?? historyOffer?.id;
  const earlierRule = review?.scope === "TEAM" && review.behavior && !review.on && !pendingOffer &&
    (conversation && !review.unchecked || discussionId === "new") && confirmation?.draftVersion !== review.draftVersion
    ? `${conversation?.runId ?? "new"}:${review.draftVersion}` : null;
  const earlierRuleClosed = !!earlierRule && openedEarlierRule !== earlierRule;
  // Earlier Team work and its emergency stop live here too, so they stay in reach when nothing newer is saved.
  const hasRule = !!presentedOffer || !!recoveredSaved || !archived && !!(review?.behavior || review?.earlierPersonal || teamControls && (snapshot?.canContinue || snapshot?.savedControls));
  const [view, setView] = useState(returned?.view ?? "talk");
  const currentDecision = offered ?? (review?.behavior ? review.draftVersion : null);
  const [selection, setSelection] = useState<{ decision: typeof currentDecision; pane: RulePane } | undefined>(() =>
    firstVersion && !offered && review?.editVersions?.[firstVersion.pane] === firstVersion.id
      ? { decision: currentDecision, pane: firstVersion.pane } : undefined);
  const rulePane = useRef<HTMLDivElement>(null);
  const [seenOffer, setSeenOffer] = useState<string | null>(null);
  useEffect(() => { if (offered && view === "rule") setSeenOffer(offered); }, [offered, view]);
  const baseDraftVersion = conversation?.baseDraftVersion;
  const lastDecision = useRef<typeof currentDecision>(null);
  const messages = [...(history?.messages ?? []), ...(conversation?.messages ?? [])];
  const offerReceipts = new Map(messages.filter(message => message.role === "host" && message.receipt?.offerMessageId)
    .map(message => [message.receipt!.offerMessageId, message.receipt!]));
  const unique = [...new Map(messages.map(message => [message.sequence, message])).values()].sort((a, b) => a.sequence - b.sequence).map(message => {
    const receipt = offerReceipts.get(message.id);
    if (!receipt || !message.offerDigest || receipt.offerDigest !== message.offerDigest
        || !Object.hasOwn(historyCheckLabel, receipt.status)) return message;
    return { ...message, offerCheck: { status: receipt.status as keyof typeof historyCheckLabel, eligible: receipt.eligible === true } };
  });
  const before = history ? history.before : conversation?.before;
  const latestMessage = conversation?.messages.at(-1)?.sequence;
  const lastMessage = useRef<typeof latestMessage>(undefined);
  const awaitingReply = useRef(submittedHere && !place);
  const accept = (next: Snapshot, readConfirm = false, order = ++snapshotOrder.current.issued) => {
    if (discussionId && (discussionId === "new" ? next.conversation !== null : next.conversation?.id !== discussionId)) return;
    if (order < snapshotOrder.current.applied) return;
    const teamGeneration = next.review.activeTeam?.generation;
    // A delayed control reply can arrive after a read has already verified a later selection.
    if (typeof teamGeneration === "number" && teamGeneration < snapshotOrder.current.teamGeneration) return;
    const previous = snapshotRef.current;
    const oldRun = previous?.conversation, newRun = next.conversation;
    if (previous && previous.review.draftVersion > next.review.draftVersion) return;
    if (oldRun && (!newRun || oldRun.version > newRun.version)) return;
    if (oldRun && newRun && oldRun.version === newRun.version &&
        (oldRun.runId !== newRun.runId ||
         !running(oldRun) && running(newRun) && !oldRun.offer ||
         oldRun.confirmation && !newRun.confirmation ||
         oldRun.offerStale && newRun.offer ||
         hasConfirmReceipt(oldRun) && !hasConfirmReceipt(newRun))) return;
    snapshotOrder.current.applied = order;
    if (typeof teamGeneration === "number") snapshotOrder.current.teamGeneration = teamGeneration;
    snapshotRef.current = next;
    setSnapshot(next); setMissedReads(0); setUnavailable(false);
    if (next.conversation?.messages.length) setHistory(previous => {
      const page = next.conversation!;
      const newFirst = page.messages[0].sequence;
      // Keep messages already loaded in this visit as the server's latest page moves.
      const older = (oldRun?.messages ?? []).filter(message => message.sequence < newFirst);
      if (!older.length) return previous;
      return { before: previous ? previous.before : oldRun!.before,
        messages: [...(previous?.messages ?? []), ...older] };
    });
    const pending = pendingRef.current;
    // The stored receipt ID is derived from the immutable run ID bound to the admitted version.
    if (!readConfirm || pending?.target !== target) return;
    const sameRun = newRun?.runId === pending.runId && newRun.version === pending.expectedVersion;
    if (newRun && (sameRun || newRun.version > pending.expectedVersion) && confirms(newRun, pending)) {
      rememberConfirm(null);
    } else if (pending.rejected) {
      rememberConfirm(null);
      if (newRun && sameOfferAvailable(newRun, pending))
        setError(sameOfferAfterRejection);
      else if (newRun?.offerStale || newRun?.offer || !sameRun)
        setError("This offer has changed. Nothing was saved by this confirmation.");
      else setError("This confirmation was not accepted. Review the saved work below.");
    }
  };
  async function refresh(signal = lifecycle.current?.signal, readConfirm = false) {
    // GETs keep their start order; POST results establish a barrier when they return.
    const order = ++snapshotOrder.current.issued;
    const next = await requestRef.current<Snapshot>(endpoint(), "GET", undefined, signal).catch(failure => {
      if (!signal?.aborted && order >= snapshotOrder.current.applied) {
        if (!refused(failure)) setMissedReads(count => count + 1);
        else {
          // An earlier read that arrives late must not bring the old progress back.
          snapshotOrder.current.applied = order;
          setUnavailable(true); setReadNotice("");
        }
      }
      throw failure;
    });
    if (signal?.aborted) return;
    accept(next, readConfirm, order);
    if (snapshotRef.current === next) return next;
  }
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    // A running request is read by the timer below.
    if (!initial) void refresh(controller.signal).catch(() => { if (!controller.signal.aborted) setError("Studio is unavailable for this discussion."); });
    return () => controller.abort();
  }, [draftPath]);
  async function bindDiscussion(signal?: AbortSignal) {
    const binding = await requestRef.current<DiscussionLease>(endpoint("current-discussion"), "POST", {}, signal);
    if (!signal?.aborted) setDiscussionLease(binding);
  }
  const openDiscussionId = discussionId ?? conversation?.id;
  const needsDiscussionBinding = !!recoveryDigest || !!pendingOffer?.recovered;
  useEffect(() => {
    // A normal Studio read does not write, even when opening a saved discussion.
    if (archived || !openDiscussionId || !needsDiscussionBinding) return;
    const controller = new AbortController();
    void bindDiscussion(controller.signal).catch(() => { if (!controller.signal.aborted) setDiscussionLease(undefined); });
    return () => controller.abort();
  }, [draftPath, archived, openDiscussionId, needsDiscussionBinding]);
  useLayoutEffect(() => {
    (submittedHere && !place ? document.getElementById("studio-message") : heading.current)?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const target = decisionFocus.current === "readback" ? decisionReadback.current
      : decisionFocus.current === "result" ? decisionResult.current : null;
    if (!target) return;
    decisionFocus.current = null;
    target.focus({ preventScroll: true });
  });
  // History can't take the focus until the discussion has loaded.
  const returnFocus = useRef(!!returned);
  useEffect(() => {
    if (!returnFocus.current || !historyButton.current || historyButton.current.disabled) return;
    returnFocus.current = false;
    if ([document.body, heading.current].includes(document.activeElement as HTMLElement)) historyButton.current.focus({ preventScroll: true });
  });
  function closeSetup(unconfirmed: boolean) {
    const focus = { invoker: setupInvoker.current, refreshed: false };
    setSetupFocus(focus);
    setSetupOpen(false);
    if (unconfirmed) setError("Saving settings could not be confirmed. Check saved settings without sending them again.");
    const signal = lifecycle.current?.signal;
    void refresh(signal).catch(() => {}).then(() => {
      if (!signal?.aborted) setSetupFocus(current => current === focus ? { ...focus, refreshed: true } : current);
    });
  }
  const live = running(conversation);
  const refusal = unavailable && `This discussion is unavailable. You may no longer have access to it.${
    pendingConfirm?.rejected ? " The confirmation was not accepted. Check saved work before continuing."
      : uncertain || confirmationPending ? " Daymark can’t show whether your confirmation was saved. Check saved work; do not confirm again."
      : live ? " Daymark can’t show whether your request finished. It was not sent again." : ""}`;
  // Before the first setup, the notice above the message box has the Configure button instead.
  const canOpenSettings = !!snapshot && !!review && !canConfigureAssistant(snapshot.availability);
  useLayoutEffect(() => {
    if (setupOpen || !setupFocus) return;
    if (document.activeElement === document.body || document.activeElement === setupFocus.invoker) {
      // The More summary is the invoker for configured Studio. Wait for the
      // first save to replace Configure before choosing its focus target.
      const target = moreSettings.current ?? (setupFocus.refreshed ? setupInvoker.current ?? heading.current : null);
      target?.focus({ preventScroll: true });
    }
    if (setupFocus.refreshed) setSetupFocus(undefined);
  }, [setupOpen, setupFocus, canOpenSettings]);
  const stopping = stopPending || conversation?.status === "CANCELLING";
  const working = !archived && (live && !unavailable || busy === "turn" || busy === "confirm");
  const confirming = busy === "confirm" || confirmation?.status === "PREPARING", unreachable = live && missedReads > 1;
  const step = live && !unavailable && !stopping && !confirming ? conversation?.progress : undefined;
  // Show where the reply will appear, once, after the person sends. Later reading is left alone.
  useEffect(() => { if (step && awaitingReply.current && follow.current) list.current?.querySelector(".shared-waiting")?.scrollIntoView({ block: "nearest" }); }, [!!step]);
  const progress = working && (unreachable ? "Can’t reach Daymark. Trying again…" : stopping ? "Stopping this request…"
    : confirming ? confirmationText.PREPARING : step ? waiting[step.step][0] : "Sending your request…");
  const canRestoreText = !archived && !text && !busy && !working && !firstTurn && !!snapshot && !!tabValue(unassignedTextKey);
  function restoreUnsentText() {
    if (!canRestoreText || action.current || !unassignedTextKey || !draftKey || drafts.get(draftPath)) return;
    try {
      const earlier = sessionStorage.getItem(unassignedTextKey);
      if (!earlier || sessionStorage.getItem(draftKey)) return;
      if (earlier.length > 8192) throw new Error("Earlier text exceeds the composer limit");
      sessionStorage.setItem(draftKey, earlier);
      if (sessionStorage.getItem(draftKey) !== earlier) throw new Error("Could not verify restored text");
      drafts.set(draftPath, earlier);
      setText(earlier);
      setError("");
      storeTab(unassignedTextKey, null);
      document.getElementById("studio-message")?.focus();
    } catch { setError("Earlier unsent text is still saved separately. It could not be restored here."); }
  }
  const replyFailed = conversation?.status === "BLOCKED" && !!conversation.code &&
    (conversation.code.startsWith("PROVIDER_REPLY_") || ["PROVIDER_RESPONSE_INVALID", "PROVIDER_TIMEOUT", "PROVIDER_UNAVAILABLE"].includes(conversation.code));
   const replyRecovery = replyFailed && !uncertain && !error && !decisionUnverified ? conversation : null;
  const checkedReply = replyRecovery && replyReadback?.runId === replyRecovery.runId ? replyReadback : null;
   function finishFirstTurn(next: Snapshot) {
    const id = next.conversation?.id;
    if (!id || id === "new" || !selectDiscussion) throw new Error("Missing discussion");
    rememberFirstTurn(null);
    changeText("");
    const chosen = selection?.decision === currentDecision && (selection?.pane === "live" || selection?.pane === "draft")
      ? selection.pane : undefined;
    const versionId = chosen && review?.editVersions?.[chosen];
    selectDiscussion(id, next, chosen && versionId ? { pane: chosen, id: versionId } : undefined);
  }
  async function readSavedState() {
    if (suggestionOperation) { await readSuggestionDecision(suggestionOperation); return; }
    if (archived) {
      await refresh().catch(() => setError("This saved discussion is unavailable."));
      return;
    }
    if (firstTurn) {
      if (action.current) return;
      const signal = lifecycle.current?.signal;
      action.current = true;
      setBusy("first-read");
      setError("");
      try {
        const next = await requestRef.current<(Snapshot & { operation: { id: string; discussionId: string; runId: string; version: number } })
          | { firstSubmission: { operationId: string; status: "CLOSED" } }>(
          `${path}/discussions/operations/${encodeURIComponent(firstTurn)}`, "POST", {}, signal);
        if (signal?.aborted) return;
        if ("firstSubmission" in next) {
          if (next.firstSubmission.operationId !== firstTurn || next.firstSubmission.status !== "CLOSED") throw new Error("Wrong submission");
          awaitingReply.current = false;
          rememberFirstTurn(null);
          setReadNotice("Your message wasn’t sent. Your text is still here.");
          requestAnimationFrame(focusComposer);
          return;
        }
        const { conversation: saved, operation } = next;
        if (operation.id !== firstTurn || operation.version !== 1 || !saved || saved.id !== operation.discussionId
            || saved.version < 1 || saved.version === 1 && saved.runId !== operation.runId) throw new Error("Wrong discussion");
        finishFirstTurn(next);
      } catch {
        if (!signal?.aborted) setError("Could not confirm whether your message was saved. Check the saved result again.");
      } finally {
        action.current = false;
        if (!signal?.aborted) setBusy("");
      }
      return;
    }
    const pending = pendingRef.current;
    if (pending?.target === target) {
      const signal = lifecycle.current?.signal;
      setError("");
      try {
        const saved = (await refresh(signal, true))?.conversation;
        if (pendingRef.current !== pending || !saved || saved.version <= pending.expectedVersion) return;
        let before = saved.before;
        while (before !== null && pendingRef.current === pending && !signal?.aborted) {
          const page = await requestRef.current<Page>(endpoint("history", before), "GET", undefined, signal);
          if (pendingRef.current !== pending || signal?.aborted) return;
          if (confirms(page, pending)) { rememberConfirm(null); return; }
          if (page.before !== null && page.before >= before) return;
          before = page.before;
        }
      } catch {
        if (!signal?.aborted && pendingRef.current === pending)
          setError(pending.rejected ? "Saved work is unavailable. The confirmation was not accepted."
            : "The saved confirmation could not be read. Do not confirm again.");
      }
      return;
    }
    if (!replyRecovery) {
      if (!decisionUnverified) setError("");
      setReadNotice("");
      try {
        const latest = await refresh();
        if (latest) {
          if (!action.current && openDiscussionId && (latest.conversation?.unsavedHistoryOffer?.recoveryDigest || latest.conversation?.offer?.recovered))
            await bindDiscussion(lifecycle.current?.signal);
          setError("");
          setDecisionUnverified("");
          setReadNotice("Checked. This page shows the latest saved work.");
        }
      } catch { if (!decisionUnverified) setError("Saved work is unavailable."); }
      return;
    }
    const { runId, version, code, messages } = replyRecovery;
    const message = messages.filter(item => item.role === "user").at(-1);
    const signal = lifecycle.current?.signal;
    setReplyReadback(null);
    try {
      const saved = (await refresh(signal))?.conversation;
      if (saved?.runId === runId && saved.version === version && saved.status === "BLOCKED" &&
          saved.code === code && !saved.offer && !saved.offerStale && message &&
          saved.messages.filter(item => item.role === "user").at(-1)?.id === message.id)
        setReplyReadback({ runId, checked: true });
    } catch {
      if (!signal?.aborted) setReplyReadback({ runId, checked: false });
    }
  }
  useEffect(() => {
    if (archived || unavailable || !live && busy !== "confirm") return;
    // A lost read must not end the wait: the reply can already be saved.
    const timer = window.setTimeout(() => { void refresh().catch(() => {}); }, missedReads ? 2000 : 250);
    return () => window.clearTimeout(timer);
  }, [snapshot, live, busy, missedReads, unavailable]);
  useLayoutEffect(() => {
    if (!list.current) return;
    const changed = lastDecision.current !== currentDecision;
    const wasProposal = typeof lastDecision.current === "string";
    const hasNewMessage = lastMessage.current !== latestMessage;
    lastDecision.current = currentDecision;
    lastMessage.current = latestMessage;
    if (anchor.current && !snapshot) return;
    if (anchor.current) {
      const article = list.current.querySelector(`[data-sequence="${anchor.current.sequence}"]`);
      if (article) list.current.scrollTop += article.getBoundingClientRect().top - list.current.getBoundingClientRect().top - anchor.current.offset;
      else list.current.scrollTop = list.current.scrollHeight;
      anchor.current = null;
    } else if (discussionId === "new" && !conversation) {
      // A new discussion starts at its own first words, not at the saved rule below them.
      list.current.scrollTop = 0;
    } else if (awaitingReply.current && hasNewMessage) {
      // Show the new turn even when Send was pressed while reading older messages.
      list.current.querySelector(`[data-sequence="${latestMessage}"]`)?.scrollIntoView({ block: "start" });
      if (!running(conversation)) awaitingReply.current = false;
    } else if (changed && (follow.current || wasProposal && typeof currentDecision === "number")) {
      awaitingReply.current = false;
      list.current.scrollTop = list.current.scrollHeight;
    } else if (follow.current && hasNewMessage) {
      list.current.scrollTop = list.current.scrollHeight;
    }
    if (changed && conversation?.offer || hasNewMessage && !running(conversation)) awaitingReply.current = false;
    measure();
  }, [snapshot, history, currentDecision, latestMessage]);
  function measure() {
    const node = list.current;
    if (!node) return;
    scrollPosition.current = node.scrollTop;
    follow.current = node.scrollHeight - (node.scrollTop + node.clientHeight) < 24;
    setAtEnd(follow.current);
  }
  function firstInView(): Anchor | null {
    const top = list.current?.getBoundingClientRect().top ?? 0;
    const article = [...list.current?.querySelectorAll<HTMLElement>("[data-sequence]") ?? []].find(element => element.getBoundingClientRect().bottom > top);
    return article?.dataset.sequence ? { sequence: article.dataset.sequence, offset: article.getBoundingClientRect().top - top } : null;
  }
  async function older() {
    if (!before || !list.current || busy) return;
    setBusy("history");
    try {
      const page = await requestRef.current<Page>(endpoint("history", before), "GET", undefined, lifecycle.current?.signal);
      if (!list.current) return;
      anchor.current = firstInView();
      setHistory(prior => ({ before: page.before, messages: [...page.messages, ...(prior?.messages ?? []), ...(conversation?.messages ?? [])] }));
    } catch { setError("Earlier messages are unavailable."); }
    finally { setBusy(""); }
  }
  async function readDiscussions(more = false) {
    if (busy) return;
    const signal = lifecycle.current?.signal;
    setBusy("history"); setError("");
    try {
      const before = more && discussionList?.before;
      const next = await requestRef.current<Discussions>(`${path}/discussions${before ? "?before=" + encodeURIComponent(before) : ""}`,
        "GET", undefined, signal);
      if (!signal?.aborted) setDiscussionList(before ? { ...next, items: [...(discussionList?.items ?? []), ...next.items] } : next);
    } catch { if (!signal?.aborted) setError("Discussion history is unavailable."); }
    finally { setBusy(""); }
  }
  const lastRequest = conversation?.messages.filter(message => message.role === "user").at(-1)?.text;
  const showingHistory = discussionList !== null;
  useLayoutEffect(() => { if (showingHistory) historyHeading.current?.focus(); }, [showingHistory]);
  function saveUncheckedSuggestion(input: ConfirmInput) {
    if (pendingRef.current || action.current || legacyMatches || legacyTaskViewPending || suggestionOperation) return;
    const pending = { ...input, target };
    rememberConfirm(pending);
    void send("confirm", input, pending);
  }
  // An action or an automatic read that hangs leaves the result unclear, so the person can look at what was saved.
  useEffect(() => {
    setSlow(false);
    if (!busy && !live) return;
    const timer = window.setTimeout(() => setSlow(true), 2000);
    return () => window.clearTimeout(timer);
  }, [busy, live, snapshot]);
   function finishSuggestion(next: Snapshot, expected: SuggestionOperation) {
     const receipt = next.suggestionDecision;
     if (!receipt || receipt.operationId !== expected.operationId || receipt.offerDigest !== expected.offerDigest
         || receipt.applied !== expected.apply || !receipt.revisionId || !receipt.evidenceId)
       throw new Error("Wrong suggestion decision");
     storeTab(suggestionKey, null);
     setSuggestionOperation(null);
     setPreview(undefined);
     accept(next);
     setError("");
     setReadNotice(receipt.applied ? "The checked change was turned on." : "The checked draft was saved for later.");
     setSelection(undefined);
      setView("rule");
       if (receipt.applied && taskViewApplied && next.review.on && next.review.editVersions?.live === receipt.revisionId) taskViewApplied();
      else focusSavedResult();
    }
    function focusSavedResult() {
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body && document.activeElement instanceof HTMLElement
          && !document.activeElement.matches(":disabled")) return;
        const target = [savedHeading.current, rulePane.current, heading.current].find(element => element?.getClientRects().length);
        target?.focus({ preventScroll: true });
      });
    }
    function resolveSuggestionDecision(next: Snapshot, operation: SuggestionOperation) {
      const closed = next.closedDecision;
      if (next.suggestionDecision || closed?.operationId !== operation.operationId || closed.status !== "CLOSED") {
        finishSuggestion(next, operation);
        return;
      }
      storeTab(suggestionKey, null);
      setSuggestionOperation(null);
      setPreview(undefined);
      accept(next);
      setError("");
      decisionFocus.current = "result";
      setReadNotice(closed.reason === "SUGGESTION_CHANGED" ? "The suggestion changed. Review the current suggestion before deciding."
        : closed.reason === "CHECK_OUTDATED" ? "This check is out of date. Check again."
        : "That decision wasn’t saved and can no longer go through. Check the suggestion again before deciding.");
    }
    async function readSuggestionDecision(operation: SuggestionOperation) {
     if (action.current) return;
     action.current = true; setBusy("read-decision");
      const signal = lifecycle.current?.signal;
      try {
         const path = endpoint(`suggestion-operations/${encodeURIComponent(operation.operationId)}`);
         const next = await requestRef.current<Snapshot>(path, "GET", undefined, signal).catch(failure => {
           if ((failure as { status?: number })?.status !== 404 || signal?.aborted) throw failure;
           return requestRef.current<Snapshot>(path, "POST", {}, signal);
         });
         if (signal?.aborted) return;
         resolveSuggestionDecision(next, operation);
     } catch {
       if (!signal?.aborted) setError("Daymark couldn’t verify that decision. It has not been sent again.");
     } finally { action.current = false; setBusy(""); }
   }
   async function checkSuggestion(exact: ConfirmInput) {
     if (action.current || suggestionOperation) return;
      action.current = true; setBusy("suggestion-preview"); setError(""); setReadNotice(""); setPreview(undefined);
     const signal = lifecycle.current?.signal;
     const path = endpoint("suggestion-preview");
     const query = new URLSearchParams({ runId: exact.runId, version: String(exact.expectedVersion), offerDigest: exact.offerDigest });
     try {
       const result = await requestRef.current<SuggestionPreview>(`${path}${path.includes("?") ? "&" : "?"}${query}`, "GET", undefined, signal);
        if (!signal?.aborted) {
          setPreview({ exact, result });
          requestAnimationFrame(() => proposalCard.current?.querySelector<HTMLElement>(".shared-decision h3")?.focus());
        }
     } catch {
       if (!signal?.aborted) setError("This suggestion couldn’t be checked. Check saved work and review it again.");
     } finally { action.current = false; setBusy(""); }
   }
   async function decideSuggestion(apply: boolean) {
     if (action.current || suggestionOperation || !exactPreview?.result.token) return;
      const operationId = crypto.randomUUID(), { exact, result } = exactPreview;
      const operation = { operationId, offerDigest: exact.offerDigest, apply };
       action.current = true; setBusy("suggestion-decision"); setError(""); setReadNotice("");
      storeTab(suggestionKey, JSON.stringify(operation));
      setSuggestionOperation(operation);
     const signal = lifecycle.current?.signal;
     try {
       const next = await requestRef.current<Snapshot>(endpoint(apply ? "apply-suggestion" : "save-suggestion"), "POST",
         { ...exact, operationId, token: result.token }, signal);
         if (!signal?.aborted) resolveSuggestionDecision(next, operation);
      } catch {
         if (!signal?.aborted) {
           decisionFocus.current = "readback";
           setError("Daymark can’t tell whether the decision was saved.");
         }
     } finally { action.current = false; setBusy(""); }
   }
   async function send(command: string, body: object, pending?: PendingConfirm, firstOperation?: string) {
    const decision = command === "approve" || command === "activate";
     if (action.current || decisionUnverified || suggestionOperation) return;
    action.current = true; setBusy(command); setError(""); setReadNotice("");
    if (command === "turn") awaitingReply.current = true;
    const signal = lifecycle.current?.signal;
    try {
      const next = await requestRef.current<Snapshot>(endpoint(command), "POST", body, signal);
      if (!signal?.aborted) {
        if (firstOperation) {
          if (next.conversation?.version !== 1 || !next.conversation.messages.some(message => message.id === firstOperation && message.role === "user"))
            throw new Error("Unverified first submission");
          finishFirstTurn(next);
          return;
        }
         accept(next, !!pending);
         if (command === "confirm" && loadTaskView && snapshotRef.current === next && next.review.personalReviewRevisionId
             && next.conversation?.confirmation?.status === "CHECKED"
              && next.conversation.confirmation.revisionId === next.review.personalReviewRevisionId) {
           setView("rule");
           setSelection(undefined);
         }
        if (command === "prepare-again") {
          setView("rule");
          setSelection(undefined);
          if (next.recoveredSavedOffer?.current) setOpenedEarlierRule(`${next.conversation?.runId ?? "new"}:${next.review.draftVersion}`);
          requestAnimationFrame(() => rulePane.current?.focus({ preventScroll: true }));
        }
        // The rechecked version is a new one. Keep it open so the person can go on to approve it.
          if (command === "recheck") setOpenedEarlierRule(`${next.conversation?.runId ?? "new"}:${next.review.draftVersion}`);
          if (command === "activate" && loadTaskView && snapshotRef.current === next && next.review.on) {
            setView("rule");
            setSelection(undefined);
            setReadNotice(`${next.review.name ?? "Task view"} is now in use.`);
          }
         if (["confirm", "activate", "approve", "disable", "recheck"].includes(command)) focusSavedResult();
         if (command === "undo-suggestion") requestAnimationFrame(focusComposer);
         if (command === "turn") changeText("");
      }
    } catch (failure) {
      if (signal?.aborted) return;
      if (pending && pendingRef.current !== pending) return;
       if (pending && failure instanceof Error && "status" in failure && failure.status === 409) {
         if (pendingOffer?.recovered) setDiscussionLease(undefined);
        snapshotOrder.current.applied = ++snapshotOrder.current.issued;
        rememberConfirm({ ...pending, rejected: true });
        await readSavedState();
        return;
      }
      if (firstOperation) {
        const rejected = failure instanceof Error && "status" in failure && [400, 409, 429].includes(Number(failure.status));
        if (rejected) rememberFirstTurn(null);
        setError(rejected ? "Daymark did not start this discussion. Check saved work before sending." :
          "The submission reply is unavailable. Check saved result before continuing.");
       } else if (command === "prepare-again") {
        const status = (failure as { status?: number })?.status;
        if (status === 409) setDiscussionLease(undefined);
        setError(failure instanceof Error && (status === 409 || status === 422)
          ? failure.message : "Daymark could not verify the new proposal. Check saved work before continuing.");
       } else if (decision) {
          setDecisionUnverified((failure as { status?: number })?.status === 409
           ? "Your decision was not saved because saved work changed. Check saved work before deciding again."
           : "Daymark can’t tell whether your decision was saved. Check saved work before deciding again.");
        } else if (command === "turn" && "shown" in body && (failure as { code?: string })?.code === "STUDIO_VERSION_CHANGED") {
         awaitingReply.current = false;
         try {
           await refresh(signal);
           if (!signal?.aborted) setError("The version you were viewing changed. Your message was not sent. Review the current version before sending again.");
         } catch {
           if (!signal?.aborted) setError("Your message was not sent. Reopen Studio to check the current version.");
         }
       } else if (!pending) setError("The action could not be verified. Check saved work before continuing.");
    } finally { action.current = false; setBusy(""); }
  }
  function focusComposer() {
    if (document.activeElement === document.body || document.activeElement?.matches(":disabled")) {
      const composer = document.getElementById("studio-message");
      (composer?.getClientRects().length ? composer : rulePane.current)?.focus({ preventScroll: true });
    }
  }
  const stop = async () => {
    if (!conversation || !live || stopping) return;
    const signal = lifecycle.current?.signal;
    setStopPending(true);
    setError("");
    try {
      const next = await requestRef.current<Snapshot>(endpoint("cancel"), "POST", { runId: conversation.runId, expectedVersion: conversation.version }, signal);
      if (!signal?.aborted) {
        accept(next);
        if (lastRequest && ["CANCELLING", "CANCELLED"].includes(next.conversation?.status ?? "")) changeText(text || lastRequest);
        requestAnimationFrame(focusComposer);
      }
    } catch {
      if (!signal?.aborted) setError("Daymark could not tell whether the request stopped. Check saved work.");
    } finally { setStopPending(false); }
  };
  const showVersion = (pane: RulePane, focus = true) => {
    setSelection({ decision: currentDecision, pane });
    if (pane === "live" && teamControls) setShowControls(true);
    if (!focus) return;
    requestAnimationFrame(() => { if (rulePane.current) { rulePane.current.scrollTop = 0; rulePane.current.focus({ preventScroll: true }); } });
  };
  const turnOffButton = useRef<HTMLButtonElement>(null);
  const activeTeam = review?.activeTeam;
  const earlierLive = review?.scope === "TEAM"
    ? activeTeam?.status === "on" && activeTeam.behavior ? { ...activeTeam, behavior: activeTeam.behavior } : null
    : review?.earlierPersonal;
  const liveVersion: LiveVersion | null | undefined = decisionUnverified ? null : review?.on && review.behavior
    ? { behavior: review.behavior, version: review.draftVersion } : earlierLive;
  const earlierTeamStop = !review?.on && activeTeam?.status === "on"
    ? { name: activeTeam.label ?? (activeTeam.behavior ? behaviorLabel(activeTeam.behavior) : "Team customization"),
      version: activeTeam.version, generation: activeTeam.generation } : undefined;
  const replacement = !!teamControls && !!review?.approved && !review.on && !!review.behavior;
  const visibleTeamStop = replacement && !review.replacesActive && earlierTeamStop;
  const savedMiniApp = review?.behavior && "miniApp" in review.behavior ? review.behavior.miniApp : null;
  const neutral = review?.neutral || !!savedMiniApp;
  const savedStatus = review && (decisionUnverified ? "Saved status unverified" : review.on ? "In use now" : review.revoked ? "Permanently stopped" : review.activeTeam?.status === "unavailable" ? "Live status unverified" : review.turnedOff ? "Turned off" : review.reviewBlocked ? "Draft unavailable · Off" : review.approved ? "Approved · Off" : review.eligible ? "Checked draft · Off" : "Draft · Off");
  const hasSavedDraft = !archived && (!recoveredSaved || recoveredSaved.current) && !!review?.behavior;
  const livePane = liveVersion && (presentedOffer || hasSavedDraft && !review.on) ? liveVersion : null;
  const versions = {
    proposal: presentedOffer ? "Proposal" : undefined,
    live: livePane ? livePane.version === null ? "Live" : `Live (version ${livePane.version})` : undefined,
    draft: hasSavedDraft && (!livePane || !review.on) ? `Draft (version ${review.draftVersion})` : undefined,
  };
  // During a follow-up the server exposes the suggestion as read-only history.
  const savedTaskView = !!loadTaskView && !pendingOffer && !(live && presentedOffer)
    && !canPrepareAgain && !archived && (hasSavedDraft || !!livePane);
  const defaultPane = savedTaskView && livePane && (review?.on || review?.turnedOff || !hasSavedDraft) ? "live"
    : presentedOffer && !savedTaskView ? "proposal" : "draft";
  const pane = selection?.decision === currentDecision && versions[selection.pane] ? selection.pane : defaultPane;
  useEffect(() => { if (rulePane.current) rulePane.current.scrollTop = 0; }, [offered, pane, review?.draftVersion]);
   const switchVersions = Object.values(versions).filter(Boolean).length > 1;
  const showEarlierLive = pane === "live" && !review?.on ? livePane : null;
  const showSavedDraft = pane === "draft" && hasSavedDraft || pane === "live" && !!review?.on;
   const recoveredConfirmation = snapshot?.recoveredConfirm?.receipt;
   const previewId = loadTaskView && !archived && !decisionUnverified && !uncertain && !legacyTaskViewPending && !firstTurn && !confirmationPending && !pendingOffer
     && (!recoveredConfirmation || recoveredConfirmation.status === "CHECKED" && recoveredConfirmation.revisionId === review?.personalReviewRevisionId)
     ? review?.personalReviewRevisionId : undefined;
   const decisionToken = !archived && !earlierRuleClosed && !uncertain && !legacyTaskViewPending && !firstTurn && !confirmationPending && !teamStopPending ? review?.token : null;
  const decisionDisabled = !!busy || live || !!conversation?.offer || !!decisionUnverified;
  const showProposal = pane === "proposal" && !!presentedOffer;
  const showsTeamOff = review?.scope === "TEAM" && review.behavior && showSavedDraft && savedStatus === "Turned off" && activeTeam?.status === "off";
  const revising = !!presentedOffer && ("miniApp" in presentedOffer ? presentedOffer.miniApp.comparison !== undefined : !!review?.behavior);
   const compareLive = pendingOffer?.editKind === "live";
    const comparedWith = !decisionUnverified && revising && review
     ? compareLive
       ? liveVersion && liveVersion.version !== null && "miniApp" in liveVersion.behavior
         ? { version: liveVersion.version, behavior: liveVersion.behavior.miniApp, inUse: true } : null
       : savedMiniApp && pendingOffer?.editKind !== "proposal" ? { version: review.draftVersion, behavior: savedMiniApp, inUse: review.on } : null
      : null;
   const proposalEdit = pendingOffer?.editKind === "proposal";
   const draftBasedView = !!loadTaskView && pendingOffer?.editKind === "draft" && !!liveVersion && !review?.on;
   const proposalLiveDiff = pendingOffer && "miniApp" in pendingOffer ? pendingOffer.miniApp.liveComparison : null;
   const liveReference = !decisionUnverified && liveVersion && review?.editVersions?.live;
   const exactLiveDiff = proposalLiveDiff && liveReference
     && proposalLiveDiff.revisionId === review.editVersions?.live && proposalLiveDiff.version === liveVersion.version
     && "miniApp" in liveVersion.behavior ? { version: proposalLiveDiff.version, behavior: liveVersion.behavior.miniApp, inUse: true } : null;
   const liveDiffOffer = exactLiveDiff && proposalLiveDiff && pendingOffer && "miniApp" in pendingOffer
     ? { miniApp: { ...pendingOffer.miniApp, comparison: proposalLiveDiff } } : null;
   const liveExclusions = exactLiveDiff?.behavior.settings?.excludedProjects;
   const proposedExclusions = liveDiffOffer?.miniApp.settings?.excludedProjects;
   const changedExclusions = liveExclusions && proposedExclusions
     && !sameValue([...liveExclusions].sort(), [...proposedExclusions].sort());
    const startingFresh = review?.activeTeam?.status === "off" && (discussionId === "new" || conversation?.freshTeamStart);
    const shownKind = pane === "draft" && review?.on ? "live" : pane;
    const implicitDraft = startingFresh && shownKind === "draft" && selection?.decision !== currentDecision;
    const shownId = shownKind === "proposal" ? pendingOffer?.digest : implicitDraft ? undefined : review?.editVersions?.[shownKind];
    const shown: Shown | undefined = shownId ? { kind: shownKind, id: shownId,
      ...(pendingOffer && { offerDigest: pendingOffer.digest }) } : undefined;
    const shownLabel = shown?.kind === "proposal" ? "Proposal" : shown?.kind === "live"
      ? liveVersion?.version == null ? "Live" : `Live v${liveVersion.version}` : `Draft v${review?.draftVersion}`;
    const canSend = !!snapshot?.availability.available && !!text.trim() && !/^Example:\s*$/i.test(text.trim())
      && !busy && !live && !firstTurn && !uncertain && !decisionUnverified && !legacyTaskViewPending && !suggestionOperation;
  const latest = unique.at(-1);
  const proposalMessage = presentedOffer && latest?.offer
    && (latest.id === offered || !!pendingOffer && !pendingOffer.messageId) ? latest : undefined;
   const liveCard = presentedOffer && <ProposalCard offer={proposalEdit && liveDiffOffer ? liveDiffOffer : presentedOffer}
     earlier={proposalEdit ? exactLiveDiff : comparedWith}
     proposalEdit={proposalEdit} retained={pendingOffer?.retained} decisionPending={!!suggestionOperation}
    open={() => { setView("rule"); showVersion("proposal"); }} />;
  const noProposal = !live && conversation?.notPrepared;
  const hiddenCorrection = (loadTaskView && noProposal || conversation?.blockedBy) && unique.find(
    message => message.id === `${conversation?.runId}-assistant`)?.correctionExplanation;
   const lastPreparation = unique.filter(message => message.failedRequestId || Object.hasOwn(message, "offer")).at(-1);
  const failedRequest = lastPreparation && unique.find(message => message.role === "user" && message.id === lastPreparation.failedRequestId);
  const personalStop = review?.disableToken && <div>
    {stopToken === review.disableToken ? <>
      <p>New work won’t use this rule. Changes it already made stay. Anything it has not finished will not run.</p>
      <button autoFocus
        disabled={!!busy || live} onClick={() => { setStopToken(null); void send("disable", { token: stopToken }); }}>
        Confirm turn off</button>
      <button onClick={() => { setStopToken(null); requestAnimationFrame(() => turnOffButton.current?.focus({ preventScroll: true })); }}>Cancel</button>
    </> : <button ref={turnOffButton} disabled={!!busy || live || uncertain} onClick={() => setStopToken(review.disableToken)}>
      Turn off</button>}
  </div>;
   const discussionSwitchBlocked = !!busy || !!suggestionOperation || !!loadTaskView && (live || uncertain || legacyTaskViewPending
    || !!confirmationPending || !!firstTurn || !!decisionUnverified);
  return <section className={`read-studio shared-completion-studio${teamControls ? " shared-team-studio" : ""}`} aria-label="Customization Studio">
    <header className="rs-chat-head">
      <button type="button" className="quiet-button shared-studio-back" onClick={back}>{backLabel}</button>
      <div className="studio-heading">
        <h1 ref={heading} tabIndex={-1}><span className="sr-only">Customization Studio: </span>{loadTaskView ? review?.name ?? "Task view" : teamControls ? teamControls.project.name : review?.name ?? "New customization"}</h1>
        {teamControls ? <p>Team admin</p> : <p className="shared-personal-scope">{loadTaskView ? "Across all your Personal projects" : "Personal"}</p>}
      </div>
      {!archived && (teamControls || loadTaskView && conversation || loadTaskView && discussionId === "new") && <div className="shared-studio-tools">
        <button type="button" disabled={discussionId === "new" || discussionSwitchBlocked} onClick={() => selectDiscussion?.("new")}>New discussion</button>
        <button ref={historyButton} type="button" disabled={discussionSwitchBlocked} onClick={() => void readDiscussions()}>History</button>
      </div>}
      {!archived && canOpenSettings && <details className="studio-more-settings" onKeyDown={event => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.stopPropagation();
        event.currentTarget.open = false;
        moreSettings.current?.focus({ preventScroll: true });
      }}>
        <summary ref={moreSettings}>More<span className="sr-only"> Studio options</span></summary>
        <div><button type="button" ref={setupInvoker} className="quiet-button shared-studio-back shared-studio-settings"
          disabled={!!busy || live || uncertain || !!firstTurn} onClick={event => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            moreSettings.current?.focus({ preventScroll: true });
            setSetupOpen(true);
          }}>Assistant settings</button></div>
      </details>}
       {archived && <div className="shared-studio-tools">
        <button type="button" onClick={returnToDiscussion}>Back to current discussion</button>
        <button type="button" aria-describedby="resume-effect" onClick={() => discussionId && selectDiscussion?.(discussionId)}>Resume this discussion</button>
      </div>}
      {archived && <p id="resume-effect"><strong>Read only.</strong> {loadTaskView
        ? "If you resume, your next request will use the latest saved draft. The view in use stays the same until you choose a replacement."
        : "If you resume, your next request will be based on the project’s latest saved version. The rule in use stays the same until you turn on a replacement."}</p>}
    </header>
       {suggestionOperation && !busy ? <div className="rs-error" role="alert">{error || "Daymark hasn’t verified the last decision."}{" "}
         If it wasn’t saved, checking will stop it.{" "}
       <button ref={decisionReadback} type="button" className="shared-readback" onClick={() => void readSuggestionDecision(suggestionOperation)}>Check saved work</button></div>
        : decisionUnverified ? <div className="rs-error" role="alert">{decisionUnverified}{" "}<button type="button" className="shared-readback" onClick={() => void readSavedState()}>Check saved work</button></div>
       : refusal && !firstTurn ? <p role="alert">{refusal}</p> : error ? <p role="alert">{error}</p> : firstTurn && !busy ?
      <p role="alert">Check the original submission. Checking won’t send it again.</p> : !archived && uncertain && !busy && !confirmationPending &&
       <p role="alert">{pendingConfirm?.rejected ? "The confirmation was not accepted. Check saved work before continuing."
         : "The confirmation reply is unavailable. Check saved work; do not confirm again."}</p>}
    {readNotice && <p ref={decisionResult} tabIndex={-1} className="studio-decision-notice" role="status">{readNotice}</p>}
    {discussionList && <section className="studio-history" aria-label="Discussion history">
      <button type="button" className="studio-link" onClick={() => { setDiscussionList(null); requestAnimationFrame(() => historyButton.current?.focus({ preventScroll: true })); }}>← Back to the current discussion</button>
      <h2 ref={historyHeading} tabIndex={-1}>Discussion history</h2>
      <p className="muted">Reading an earlier discussion changes nothing.</p>
      {!discussionList.before && !discussionList.items.some(item => item.id !== discussionId) && <p>No other discussions yet.</p>}
      <ul>{discussionList.items.filter(item => item.id !== discussionId).map(item => <li key={item.id}>
        <button type="button" onClick={() => viewDiscussion?.(item.id, { view, anchor: follow.current ? null : firstInView() })}><strong>{item.title || "Saved discussion"}</strong><span>{new Date(item.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span></button></li>)}</ul>
      {discussionList.before && <button type="button" disabled={!!busy} onClick={() => void readDiscussions(true)}>Load more discussions</button>}
    </section>}
    <div className={`studio-panes${hasRule ? "" : " alone"}`} data-view={view} inert={!!discussionList}>
    {hasRule && <div className="studio-switch" role="group" aria-label="Show">
      <button type="button" aria-pressed={view === "talk"} onClick={() => setView("talk")}>Conversation</button>
        <button type="button" aria-pressed={view === "rule"} onClick={() => setView("rule")}>{loadTaskView ? "Preview" : "Rule"}{presentedOffer && <span className="studio-new"> · {seenOffer === offered || !pendingOffer ? "Proposed" : "Proposal ready"}</span>}</button>
    </div>}
    <div className="studio-talk">
     <div ref={list} className="rs-messages" aria-label="Studio conversation" tabIndex={0} onScroll={event => {
       if (event.currentTarget.scrollTop < scrollPosition.current) awaitingReply.current = false;
       measure();
     }}
       onWheel={event => { if (event.deltaY < 0) awaitingReply.current = false; }}
       onTouchMove={() => { awaitingReply.current = false; }}
       onKeyDown={event => {
         if (["ArrowUp", "PageUp", "Home"].includes(event.key)) awaitingReply.current = false;
       }}>
      {archived && <h2>Saved discussion · Read only</h2>}
      {discussionId === "new" && <section className="customization-empty" aria-label="New discussion">
        <h2>New discussion</h2>
        <p>{loadTaskView ? "Describe which tasks to show and how to group them. Earlier discussions and saved views are unchanged."
          : "What would you like Daymark to do? Earlier discussions and rules are unchanged."}</p>
        {snapshot?.availability.tasks && <Suggestions team={!!teamControls} taskView={!!loadTaskView} choose={canSuggest ? suggest : undefined} />}
      </section>}
      {before && <button type="button" disabled={!!busy} onClick={() => void older()}>Load earlier messages</button>}
       {unique.map(message => (loadTaskView && noProposal || conversation?.blockedBy) && message.id === `${conversation?.runId}-assistant` ? null
       : <article data-sequence={message.sequence} className={`rs-message ${message.role === "user" ? "rs-yours" : "rs-assistant"}`} key={message.id}>
        <strong>{message.role === "user" ? "You" : message.role === "assistant" ? "Daymark assistant" : "Daymark"}</strong>
          {message.receipt?.status === "UNSAVED" && confirmationNeedsAttention && confirmation?.status === "UNSAVED" ? null
           : message.receipt?.status === "CHECKED" ? <p>{message.receipt.eligible
           ? "The draft was saved and its examples matched." : "The examples passed, but the draft did not qualify for approval."}</p>
              : message === proposalMessage ? null : message.role === "assistant"
                ? replyText(message.offer && /^Review what this proposal would do and what should happen in the examples\. It hasn['’]t been saved as a draft\.$/.test(message.text)
                  ? closed(`Suggested: ${behaviorLabel(message.offer)}`) : message.text)
                : <p>{message.text}</p>}
            {message === proposalMessage && liveCard}
            {message.correctionExplanation && replyText(`**Assistant explanation:** ${message.correctionExplanation}`)}
           {message.offer && message !== proposalMessage &&
           <details><summary>View original proposal</summary>
             <Proposal value={message.offer} exampleLabel={message.offerCheck && historyCheckLabel[message.offerCheck.status]}
               personal={review?.scope === "PERSONAL"} />
             {message.orderedExamplesOmitted && <p>The ordered examples are too large to show in discussion history.</p>}
             {review?.scope === "TEAM" && !message.orderedExamplesOmitted &&
               (!message.offerCheck || message.offerCheck.status === "CHECKED" ? <TeamExampleCoverage behavior={message.offer}
                 ordered={!!message.orderedExamples?.length} saved={!!message.offerCheck} eligible={message.offerCheck?.eligible} />
                 : !!message.orderedExamples?.length && <p>The whole-sequence check was not verified.</p>)}
             <OrderedExamples examples={message.orderedExamples} />
           </details>}
       </article>)}
        {liveCard && !proposalMessage && <article className="rs-message rs-assistant">
          <p>Daymark: the proposal below is not saved or checked.</p>{liveCard}
        </article>}
      {step && <PendingReply {...step} paused={unreachable} />}
       {(conversation?.offerStale || historyOffer) && !canPrepareAgain && !recoveredSaved && (!savedTaskView || showProposal) && <section className="shared-next-step" role="status" aria-label="Why this proposal cannot be confirmed">
        <p>This proposal can no longer be confirmed. You may have signed in again, Daymark may have restarted, or something it relied on may have changed.</p>
        {!archived && <p><strong>Next:</strong> review saved work, then describe what you want to change.</p>}
        {!archived && !historyOffer && !live && canSuggest && lastRequest && <button type="button" onClick={() => suggest(lastRequest)}>Use my last message again</button>}
      </section>}
        {confirmation && confirmationNeedsAttention && (confirmation.status !== "PREPARING" || !working && !unavailable) &&
          <p role="status">{confirmationText[confirmation.status]}</p>}
        {!discussionId && !conversation && review && !review.behavior &&
          <p>{loadTaskView ? "Describe which tasks to show and how to group them." : neutral ? "Describe the behavior you want to add or change." : "Describe what should happen when you save or complete a task."}</p>}
        {!discussionId && !conversation && review && !review.behavior && snapshot?.availability.tasks &&
          <Suggestions taskView={!!loadTaskView} choose={canSuggest ? suggest : undefined} />}
        {loadTaskView && review?.on && !conversation && <p>Describe what you’d like to change. Your current view stays in use until you choose a replacement.</p>}
          {noProposal && <section className="shared-next-step" role="status" aria-label="Why there is no proposal">
           <p>{noProposal.reason}{loadTaskView && " No draft was saved by this request."}</p>
           {noProposal.next && <p><strong>Next:</strong> {noProposal.next}</p>}
          </section>}
          {failedRequest && !archived && !live && !busy && !uncertain && !firstTurn && !decisionUnverified && !text &&
            <button type="button" onClick={() => suggest(failedRequest.text)}>Review my failed request</button>}
          {conversation?.blockedBy && <div className="shared-next-step" role="status">
           <p>“{conversation.blockedBy}” already runs at that point in a task. Daymark didn’t save another rule.</p>
           {conversation.blockedById && <p><a href={`#customization=${encodeURIComponent(conversation.blockedById)}`}>Open the rule in use</a> to revise it or turn it off.</p>}
          </div>}
          {hiddenCorrection && <article className="rs-message rs-assistant">
            {replyText(`**Assistant explanation:** ${hiddenCorrection}`)}
          </article>}
         {review?.legacyDraft && !conversation?.offer && <p>This project has an earlier Team draft.{teamControls && <> <button type="button" className="studio-link" onClick={teamControls.openEarlier}>Read or continue it</button></>}</p>}
    </div>
     <div className="shared-studio-tools">
        {!atEnd && !!latestMessage && <button type="button" className="shared-jump" onClick={() => {
        if (list.current) list.current.scrollTop = list.current.scrollHeight;
       measure();
     }}>Jump to latest</button>}
      {replyRecovery && <p id="studio-reply-recovery" role="status">
         {checkedReply?.checked ? "Checked. This message is saved; no new proposal was received."
           : checkedReply ? "Daymark couldn’t check saved work." : "See what Daymark kept."}{" "}
         Checking won’t send your message again.{pendingOffer?.retained && <> Your earlier suggestion is unchanged.</>}
      </p>}
           {!suggestionOperation && !decisionUnverified && (!!error || slow || !!legacyPending || !!firstTurn || uncertain || unavailable || unreachable || replyFailed || !!confirmationNeedsAttention) && <button type="button" className="shared-readback" aria-describedby={replyRecovery ? "studio-reply-recovery" : undefined}
          disabled={!!firstTurn && !!busy} onClick={() => void readSavedState()}>{firstTurn ? "Check saved result" : "Check saved work"}</button>}
       {legacyControl}
       {canRestoreText && <button type="button" onClick={restoreUnsentText}>Restore earlier unsent text here</button>}
       {snapshot?.recoveredConfirm?.receipt === null && <p role="status">{sameOfferAfterRejection}</p>}
       {initial?.recoveredConfirm?.receipt && <p role="status">Earlier confirmation recovered. {
         confirmationText[initial.recoveredConfirm.receipt.status] ?? (initial.recoveredConfirm.receipt.eligible
           ? "The draft was saved and its examples matched." : "The examples passed, but the draft did not qualify for approval.")
       }</p>}
     </div>
      {!decisionUnverified && !teamControls && !review?.on && !review?.earlierPersonal && personalStop}
    {!archived && snapshot && !snapshot.availability.available && <div className="rs-setup-notice">
      <p role="status">{canConfigureAssistant(snapshot.availability)
        ? loadTaskView ? "Set up the assistant to create or edit your Task view." : "Set up the assistant to create or change a customization."
        : "The assistant is unavailable. You can still use Tasks and review saved work."}</p>
      {canConfigureAssistant(snapshot.availability) && <button ref={setupInvoker} onClick={() => setSetupOpen(true)}>Configure</button>}
    </div>}
     {!archived && <div className={`shared-request-progress${working ? " working" : ""}`} role="group" aria-label="Current request">
       <p id="shared-request-status" role="status">{progress}</p>
       {step && !unreachable && <span className="shared-request-time" role="timer" aria-label="Time so far">{clock(step.elapsedMs)}</span>}
       {working && <button type="button" aria-describedby="shared-request-status"
         disabled={!live || unavailable || stopping} onClick={() => void stop()}>Stop this request</button>}
       </div>}
       {!archived && (shown || conversation?.canUndoSuggestion) && <div className="studio-request-options">
          {shown && <span>Editing: {shown.kind === "proposal" ? "this suggestion" : shownLabel}.
            {pendingOffer && shown.kind !== "proposal" && " A checked edit replaces the current suggestion."}</span>}
         {conversation?.canUndoSuggestion && pendingOffer && <button type="button" className="studio-link"
           disabled={!!busy || live || uncertain || !!decisionUnverified} onClick={() => void send("undo-suggestion", {
             operationId: crypto.randomUUID(), runId: conversation.runId, expectedVersion: conversation.version, offerDigest: pendingOffer.digest,
           })}>Undo</button>}
       </div>}
       {!archived && <StudioComposer text={text} change={changeText} isLocked={() => action.current || !!firstTurn}
           canSend={canSend}
       submit={event => {
         event.preventDefault();
         if (!canSend || !review || action.current) return;
         setReadNotice("");
           const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (submitter && document.activeElement === submitter) document.getElementById("studio-message")?.focus({ preventScroll: true });
          const operationId = crypto.randomUUID(), fresh = discussionId === "new";
         if (fresh) rememberFirstTurn(operationId);
         void send("turn", { operationId, expectedVersion: conversation?.version ?? 0,
              expectedDraftVersion: review.draftVersion, text, ...(shown ? { shown }
                : !startingFresh && (presentedOffer && !conversation?.offerStale || review.behavior) ? { explainOnly: true } : {}) },
             undefined, fresh ? operationId : undefined);
       }} />}
    </div>
     {hasRule && <section className="studio-rule" aria-label="Rule">
        {switchVersions && <RuleVersionSwitch selected={pane} choose={version => showVersion(version, false)} versions={versions} />}
       <div ref={rulePane} className="studio-rule-body" tabIndex={0} aria-label="Rule details">
       {recoveredSaved && !recoveredSaved.current && <section className="shared-proposal" aria-label="Earlier saved draft">
         <h3>Saved version {recoveredSaved.draftVersion}</h3>
         <p>This confirmation already saved a draft. This earlier version is shown for reference.</p>
          <Proposal nativeTaskRules={nativeTaskRules} value={recoveredSaved.behavior} personal={review?.scope === "PERSONAL"} />
       </section>}
       {showProposal && <section ref={proposalCard} className="shared-proposal" aria-label="Current proposal">
        <div className="shared-decision">
              <h3 tabIndex={-1}>{archived ? "Proposed in this discussion" : revising ? "Proposed change" : loadTaskView ? "Proposed task view" : "Proposed rule"}</h3>
            <p className="state-badge">{suggestionOperation ? "Decision unverified" : "Not saved"}</p>
             {pendingOffer?.editKind && <p>Based on {pendingOffer.editKind === "proposal" ? "the earlier proposal"
               : pendingOffer.editKind === "live" ? liveVersion?.version == null ? "Live" : `Live v${liveVersion.version}` : `Draft v${review?.draftVersion}`}.</p>}
            {pendingOffer?.retained && <p>{retainedProposalNote}</p>}
           {canPrepareAgain && conversation && historyOffer && <DecisionButton
             disabled={!!busy || live || !!decisionUnverified || discussionLease?.id !== conversation.id}
             onClick={() => discussionLease && void send("prepare-again", { token: discussionLease.token,
               discussionId: conversation.id, expectedVersion: conversation.version, messageId: historyOffer.id, offerDigest: recoveryDigest })}>
             {busy === "prepare-again" ? "Preparing again…" : "Prepare again"}</DecisionButton>}
            {!archived && (canPrepareAgain || pendingOffer?.recovered) && discussionLease?.id !== conversation?.id && <button type="button" className="studio-link"
             disabled={!!busy} onClick={() => void readSavedState()}>Check current discussion</button>}
                 {pendingOffer && !uncertain && !archived && !legacyMatches && !legacyTaskViewPending && <>
                    {missingExamples ? <>
                      <p role="status">{missingExamples.untestedErrors
                        ? "The examples matched, but they can’t check how this suggestion handles some errors. Nothing has been saved. Revise the request to use Daymark’s usual error handling, or ask what can be checked."
                        : <>The examples matched, but some parts of this suggestion still need an example. Nothing has been saved.
                          {missingExamples.atLimit && ` This suggestion already has the maximum of ${exampleLimit} examples. Narrow the request so it can be checked with fewer examples.`}</>}</p>
                      <DecisionButton disabled={!snapshot?.availability.available || !conversation.canConfirm || !!busy
                        || !!decisionUnverified || !!suggestionOperation || pendingOffer.recovered && discussionLease?.id !== conversation.id}
                        onClick={() => {
                          if (action.current) return;
                          showVersion("proposal", false);
                          setView("talk");
                          if (!missingExamples.atLimit && !missingExamples.untestedErrors && !text) changeText("Add examples for the parts that haven’t been tested. Keep the rule and the existing examples unchanged.");
                          requestAnimationFrame(() => document.getElementById("studio-message")?.focus());
                        }}>{missingExamples.atLimit || missingExamples.untestedErrors ? "Revise request" : "Add missing examples"}</DecisionButton>
                    </> : !exactPreview?.result.token && <DecisionButton disabled={!conversation.canConfirm || !!busy || !!decisionUnverified || !!suggestionOperation
                     || pendingOffer.recovered && discussionLease?.id !== conversation.id} onClick={() => void checkSuggestion({
                       runId: conversation.runId, expectedVersion: conversation.version, offerDigest: pendingOffer.digest,
                     })}>{busy === "suggestion-preview" ? "Checking…" : "Check and preview"}</DecisionButton>}
                    {changedExclusions && <p>Excluded projects if you use this suggestion: {proposedExclusions!.join(", ") || "None"}.
                      {" "}In use now: {liveExclusions!.join(", ") || "None"}.</p>}
                     {exactPreview?.result.visibilityChanges && <section aria-label="Tasks that appear or disappear">
                      <h4>Tasks that appear or disappear</h4>
                      {exactPreview.result.visibilityChanges.length ? <ul>{exactPreview.result.visibilityChanges.map(({ title, projectName, before, after }, index) =>
                        <li key={index}>{title} · {projectName}: {before ?? "Hidden"} → {after ?? "Hidden"}</li>)}</ul>
                        : <p>The same tasks are shown as in the view in use.</p>}
                     </section>}
                     {exactPreview?.result.collectionChanges && <section aria-label="Changes from the view in use">
                       <h4>Changes from the view in use</h4>
                       <ul>{Object.entries({
                         newlyVisible: "Newly shown", newlyHidden: "Newly hidden", aboveCutoff: "Now within the limit",
                          belowCutoff: "Now below the limit", ...qualificationChangeLabels,
                          moved: "Changed group", reordered: "Changed order", unchanged: "Unchanged placement",
                       }).filter(([key]) => exactPreview.result.collectionChanges![key] > 0)
                         .map(([key, label]) => <li key={key}>{label}: {exactPreview.result.collectionChanges![key]}</li>)}</ul>
                     </section>}
                    {exactPreview?.result.token && !suggestionOperation && <>
                      <p role="status">Examples matched</p>
                      <div className="checked-suggestion-actions">
                        <button type="button" className="quiet-button" disabled={!!busy || !!suggestionOperation}
                          onClick={() => void decideSuggestion(false)}>Save for later</button>
                        {exactPreview.result.canApply && <DecisionButton disabled={!!busy || !!suggestionOperation} onClick={() => void decideSuggestion(true)}>
                          {review?.inUse ? "Use this change" : loadTaskView ? "Use this view" : "Turn on"}
                        </DecisionButton>}
                      </div>
                      {exactPreview.result.canApply && <p className="shared-action-note">Saves the checked change and puts it in use.
                        {review?.scope === "TEAM" && <> Changes this for everyone in {review.name}.</>}</p>}
                   </>}
                    {exactPreview && !exactPreview.result.eligible && !missingExamples && <p role="status">Daymark couldn’t verify the full change. It hasn’t been saved.</p>}
                    {!exactPreview?.result.token && <details><summary>Save a draft first</summary>
                      <p>Saves a draft, then checks its examples. Your current rule or view stays in use.</p>
                     <button type="button" className="quiet-button" disabled={!conversation.canConfirm || !!busy || !!decisionUnverified || !!suggestionOperation
                       || pendingOffer.recovered && discussionLease?.id !== conversation.id} onClick={() => saveUncheckedSuggestion({
                         runId: conversation.runId, expectedVersion: conversation.version, offerDigest: pendingOffer.digest,
                       })}>{loadTaskView ? "Save draft and check" : "Confirm and check"}</button>
                   </details>}
                 </>}
            <p className="shared-action-note">{canPrepareAgain
              ? "This earlier proposal was never saved. Prepare it again to review and check it. Your live rule won’t change."
              : archived || !pendingOffer
              ? live && !archived ? "Wait for the current request to finish before confirming." : "This proposal is here for reference and cannot be confirmed."
                  : exactPreview?.result.token || missingExamples ? "" : loadTaskView ? "Checks the examples and previews this suggestion on your tasks." : "Checks the examples without saving the suggestion."}{!archived && review?.behavior && <>{" "}
              {switchVersions ? `Saved version ${review.draftVersion}: ` : <><button type="button" className="studio-link" onClick={() => showVersion("draft")}>View saved version {review.draftVersion}</button> · </>}
              {savedStatus}</>}</p>
         </div>
         {review?.scope === "TEAM" && !("miniApp" in presentedOffer) && <p>{teamScope}</p>}
          {pendingOffer && !archived && review?.legacyDraft && <p>Confirm saves this as the current draft. The earlier Team revision stays in saved history. Any active rule stays on.</p>}
           {(proposalEdit || draftBasedView) && !archived && <section aria-label="Comparison with Live">
            <h4>Compare with Live{liveReference && liveVersion.version !== null ? ` v${liveVersion.version}` : ""}</h4>
            {liveDiffOffer && exactLiveDiff
              ? <RuleChanges value={liveDiffOffer.miniApp} earlier={exactLiveDiff} />
              : <p>{liveVersion || decisionUnverified || review?.inUse || review?.activeTeam?.status === "unavailable"
                ? "Daymark could not verify a comparison with the version in use." : "There is no Live version to compare."}</p>}
            {liveReference && <button type="button" onClick={() => showVersion("live")}>Read the Live version</button>}
          </section>}
            {previewResults && <section className="task-view-preview" aria-label="Suggestion preview on your tasks">
              <h4>{suggestionOperation ? "Task preview" : "Unsaved preview on your tasks"}</h4>
              <ReviewResults id={pendingOffer?.digest ?? ""} load={loadPreviewResults} />
            </section>}
             <Proposal nativeTaskRules={nativeTaskRules} value={exactPreview && "miniApp" in presentedOffer ? { miniApp: { ...presentedOffer.miniApp,
             outcomes: exactPreview.result.outcomes, observations: exactPreview.result.observations } } : presentedOffer}
             personal={review?.scope === "PERSONAL"} heading={behaviorLabel(presentedOffer)} earlier={comparedWith}
             exampleLabel={exactPreview?.result.eligible ? "Checked examples · All matched" : undefined} />
           {review?.scope === "TEAM" && <TeamExampleCoverage behavior={presentedOffer} ordered={!!proposalExamples?.length} />}
           <OrderedExamples examples={proposalExamples} />
       </section>}
       {showEarlierLive && review && <section className="shared-proposal" aria-label="Earlier version in use">
         <div className={`shared-decision${teamStopPending ? " shared-replacement-decision" : ""}`}>
           <h3>{review.scope === "PERSONAL" ? personalLabel(review, showEarlierLive.behavior) : teamControls?.project.name ?? behaviorLabel(showEarlierLive.behavior)}</h3>
           <p className="shared-decision-state">{showEarlierLive.version !== null && <>Version {showEarlierLive.version} · </>}
              <span className="state-badge in-use" role="status">In use now</span></p>
           {!archived && (teamControls ? <div ref={setTeamStopSlot} /> : personalStop)}
         </div>
         <Proposal value={showEarlierLive.behavior} personal={review.scope === "PERSONAL"}
           exampleLabel={"miniApp" in showEarlierLive.behavior ? miniAppCheckLabel(showEarlierLive.behavior.miniApp) : "Saved examples"} />
         <OrderedExamples examples={showEarlierLive.orderedExamples} />
       </section>}
        {showSavedDraft && review?.behavior && <section ref={savedCard} className="shared-proposal" aria-label="Saved draft">
           {presentedOffer && !switchVersions && <button type="button" className="studio-link" onClick={() => showVersion("proposal")}>← Back to proposal</button>}
          <div className={`shared-decision${visibleTeamStop || teamStopPending ? " shared-replacement-decision" : ""}`}>
            {failedTeamOffer && <p>This request created no draft.{review.draftVersion === baseDraftVersion && " The earlier saved rule is unchanged."}</p>}
           <h3 ref={savedHeading} tabIndex={-1}>{review.scope === "PERSONAL" ? personalLabel(review, review.behavior) : teamControls ? teamControls.project.name : paneTitle(behaviorLabel(review.behavior))}</h3>
            <p className="shared-decision-state"><span>Version {review.draftVersion}</span>
                <span className={`state-badge${!decisionUnverified && review.on ? " in-use" : ""}`} role="status">{savedStatus}</span></p>
            {earlierRuleClosed && <button type="button" className="shared-unfold" onClick={() => {
              setOpenedEarlierRule(earlierRule);
              if (startingFresh) showVersion("draft", false);
              requestAnimationFrame(() => savedHeading.current?.focus({ preventScroll: true }));
            }}>View version {review.draftVersion}</button>}
             {decisionToken && (loadTaskView ? <DecisionButton disabled={decisionDisabled || review.approved}
               onClick={() => void send("approve", { token: decisionToken })}>{review.approved ? "Approved" : "Approve"}</DecisionButton>
               : <DecisionButton disabled={decisionDisabled} onClick={() => void send(
                 review.approved ? "activate" : "approve", { token: decisionToken },
               )}>{review.approved ? review.turnedOff ? "Turn on again" : "Turn on" : "Approve this draft"}</DecisionButton>)}
               {!archived && !earlierRuleClosed && review.recheckToken && !uncertain && !confirmationPending && !teamStopPending && <button type="button" className="rs-primary"
                 disabled={!!busy || live || !!conversation?.offer || !!decisionUnverified} onClick={() => void send("recheck", { token: review.recheckToken })}>{review.unchecked ? "Check this version" : "Check this version again"}</button>}
             {!decisionUnverified && !archived && (teamControls ? <div ref={setTeamStopSlot} /> : review.on && personalStop)}
          </div>
              {loadTaskView && review.approved && decisionToken && <DecisionButton disabled={decisionDisabled}
                onClick={() => void send("activate", { token: decisionToken })}>Use this view</DecisionButton>}
          {!earlierRuleClosed && <>
            {previewId && loadTaskView && <section className="task-view-preview" aria-label="Draft preview on your tasks">
              <h4>Preview on your tasks</h4>
               <p>Preview leaves your tasks unchanged and doesn’t turn on this view.</p>
              <ReviewResults key={previewId} id={previewId} load={loadTaskView} />
            </section>}
            {review.scope === "TEAM" && !savedMiniApp && <p>{teamScope}</p>}
               {!decisionUnverified && !review.on && !!conversation?.offer && (review.token || review.recheckToken) && <p className="shared-action-note">This version can’t be turned on while a new proposal is open. Confirm the proposal or choose the version to edit.</p>}
               {!decisionUnverified && !review.on && <p className="shared-action-note">{review.revoked ? "This version was permanently stopped. It cannot be turned on again. Ask for a new version."
                : review.reviewBlocked === "project" ? "A Personal project referenced by this draft is deleted or unavailable. Revise the draft before approving or turning it on."
                : review.reviewBlocked === "description" ? "Daymark can’t describe this draft right now. Read it again before approving or turning it on."
               : review.unchecked ? "This version is saved, but its check did not finish, so it cannot be turned on yet. Check it, then approve it. This runs its saved examples and does not use the assistant."
               : review.recheckToken ? `${review.selectionChanged ? "The rule in use changed since this version was checked."
                 : "Something this version’s check relied on, such as the project’s members, has changed."} Check it again, then approve it. This runs its saved examples and does not use the assistant.`
               : review.semanticsChanged ? "What this version relies on has changed since it was prepared. Send a new request and review it before turning a version on."
               : review.selectionChanged ? "The rule in use changed. Send a new request and review it before turning this version on."
               : visibleTeamStop ? "Stop the rule in use before turning on this version."
                 : nativeTaskRules && savedMiniApp?.review?.gaps?.some(gap => gap.kind === "handler")
                   ? "The task examples can’t check how this draft handles some errors. Revise the draft before approving or turning it on."
                  : loadTaskView && review.approved && decisionToken ? "Approved. Choose Use this view when you’re ready."
                 : loadTaskView && review.eligible ? "Approval records your decision. It doesn’t turn on this view."
                 : review.approved && review.eligible ? review.replacesActive ? "Turn on replaces the version currently in use."
                 : review.turnedOff ? "Turning it on again uses this same checked version. It does not go back over what happened while it was off." : "It is checked and approved. Turn it on when you’re ready."
              : review.eligible ? "Approving records your agreement. It does not turn it on."
              : savedMiniApp && miniAppCheckLabel(savedMiniApp) !== historyCheckLabel.CHECKED ? miniAppCheckLabel(savedMiniApp)
              : review.checked || savedMiniApp?.outcomes
                ? "These examples do not qualify the draft for approval." : "Checked examples are unavailable."}</p>}
            {!decisionUnverified && review.occupied && <p>Another rule already runs at the same point. {review.scope === "PERSONAL"
             ? <>Turn off {review.occupants.length ? review.occupants.map(name => `“${name}”`).join(", ") : "the current rule"} before turning this one on.</>
             : "This Studio will not replace it automatically."}</p>}
              <Proposal nativeTaskRules={nativeTaskRules} value={review.behavior} checked={review.checked}
               exampleLabel={savedMiniApp ? miniAppCheckLabel(savedMiniApp) : undefined} personal={review.scope === "PERSONAL"}
               heading={review.scope === "PERSONAL" ? personalLabel(review, review.behavior) : behaviorLabel(review.behavior)} />
            {review.scope === "TEAM" && <TeamExampleCoverage behavior={review.behavior} ordered={!!review.orderedExamples?.length}
              saved eligible={review.eligible} />}
           <OrderedExamples examples={review.orderedExamples} />
         </>}
      </section>}
           {!showEarlierLive && !decisionUnverified && review && !review.on && !visibleTeamStop && !showsTeamOff && (review.scope === "TEAM" || review.behavior || review.inUse)
           && !conversation?.blockedBy && <p className="shared-current-use">{review.scope === "TEAM"
         ? review.activeTeam?.status === "on" ? neutral ? "Another rule is in use." : "Another rule is on for new tasks."
          : review.activeTeam?.status === "off" ? neutral ? "No rule is in use." : "No rule is on for new tasks."
          : "The current Team rule could not be verified."
          : loadTaskView ? review.inUse ? "Another version of this Task view is in use." : "No Task view is in use."
             : review.inUse ? `In use now: ${review.inUse}` : review.turnedOff ? "This rule is turned off." : "No rule is in use here."}</p>}
          {!switchVersions && !archived && !decisionUnverified && review?.earlierPersonal && <section className="shared-proposal" aria-label="Earlier version in use">
          <h3>{personalLabel(review, review.earlierPersonal.behavior)}</h3>
          <p className="shared-decision-state">{review.earlierPersonal.version !== null && <>Version {review.earlierPersonal.version} · </>}In use now</p>
          {personalStop}
          <details className="more-row">
            <summary><strong>Read the version in use</strong></summary>
            <Proposal value={review.earlierPersonal.behavior} personal summary={!("miniApp" in review.earlierPersonal.behavior)} />
          </details>
        </section>}
          {!switchVersions && !decisionUnverified && !archived && !review?.on && activeTeam?.status === "on" && activeTeam.behavior &&
          <details className="more-row">
            <summary><strong>Read the Team rule in use</strong>{activeTeam.version !== null && <span>Version {activeTeam.version}</span>}</summary>
            <Proposal value={activeTeam.behavior} summary={!("miniApp" in activeTeam.behavior)} />
          </details>}
          {teamControls && !decisionUnverified && !archived && (snapshot?.canContinue || snapshot?.savedControls) && <details className="shared-studio-tools more-row version-tools" hidden={showProposal} onToggle={event => {
         if (event.currentTarget.open) setShowControls(true);
       }}>
         <summary><strong>Manage versions</strong><span>For project admins: earlier work, and permanently stopping a version in an emergency</span></summary>
         {snapshot?.canContinue && <button type="button" className="quiet-button" onClick={teamControls.openEarlier}>Open earlier Team work</button>}
             {(showControls || teamRuleOn || replacement) && snapshot?.savedControls && <TeamCapability project={teamControls.project} request={request} scopeControl={null}
               back={back} backToTasks={back} openShared={back} operationScope={teamControls.operationScope} controlsOnly neutral={neutral} tasks={!!snapshot?.availability.tasks} onStopPending={setTeamStopPending}
                onStopVerified={setReadNotice}
                stopIn={teamStopSlot && review ? { element: teamStopSlot, version: review.draftVersion, replacement: replacement || !!showEarlierLive, liveView: !!showEarlierLive,
                 generation: (review.on || visibleTeamStop || showEarlierLive) && activeTeam?.status === "on" ? activeTeam.generation : undefined } : undefined}
             earlierStop={earlierTeamStop}
            onControl={() => {
              void refresh().then(() => requestAnimationFrame(() => {
                if (document.activeElement === document.body) savedHeading.current?.focus({ preventScroll: true });
              })).catch(() => setError("Saved state is unavailable."));
            }} />}
       </details>}
      </div>
    </section>}
    </div>
    {setupOpen && !archived && review && <AssistantSetup team={review.scope === "TEAM"} request={request} close={closeSetup}
      beginSave={() => {}} saved={() => closeSetup(false)} />}
  </section>;
}
