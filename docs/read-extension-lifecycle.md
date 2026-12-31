# How Daymark uses Keir

This page is for developers. It shows how a real application, Daymark, connects Keir to its own data, permissions and screens. Read [Inside Keir](https://github.com/rore/keir-core/blob/main/docs/inside-keir.md) first if you want to know how Keir itself works.

Most of the page describes Personal customizations. [Team rules](#team-projects) shows how several rules work together as one mini-app.

## Who does what

| Daymark, the host | Keir |
| --- | --- |
| Owns tasks, people and permissions | Defines the language |
| Publishes the operations a rule may use | Compiles a rule against those operations |
| Runs the assistant, the examples, approval and activation | Runs the approved compiled rule |
| Performs every read and write | Asks Daymark for each read and write |

The user's identity and the key that prevents duplicate writes always come from Daymark. They never come from the AI or the browser.

<a id="authoring-sdk"></a>
### What comes from the authoring SDK

Daymark builds its assistant with Keir's [authoring SDK](https://github.com/rore/keir-core/blob/main/authoring-sdk/README.md). It uses the SDK's separate parts instead of `createAuthoring`, because it needs more than one shared conversation: private work for each person, Team projects with roles and a history of discussions.

| From the SDK | Daymark's own |
| --- | --- |
| The assistant's instructions and its two tools | The published operations and [what they mean](#what-the-operations-mean) |
| The AI turn, with one correction at most | Conversations, history, roles and the spending limit |
| Compiling, describing a rule and testing its examples | Running each example on synthetic tasks |
| Screen parts: the message box, the rule description and the list of changes | Studio's layout, and every approval and activation |

If you're starting a new Node.js application, begin with `createAuthoring`. Use the separate parts only if you need more than it offers.

The same compiled bytes run in examples and in real use. Only the services behind them differ.

A rule has fixed limits and can make at most one change. It can't call arbitrary URLs, scripts or SQL, schedule work, wait or retry. Adding an operation means changing Daymark's published model and testing it. There is no manual editor for source or examples.

## When a rule can run

These are the moments in a Personal project. [Team projects](#team-projects) have one more.

| Moment | What the rule can do | If the rule can't run |
| --- | --- | --- |
| Before a new task is saved | Read, then allow or block | The task isn't saved |
| After a new task is saved | Read, then create one task or update the new one | The task stays saved |
| After a task is completed | Read, then create one task or update the completed one | The task stays completed |
| While a [Task view](#task-views) is shown | Show or hide each task, and place it in the view. It changes nothing | The view says that the task couldn't be checked |

Each person can turn on one Personal rule for each of the first three moments, and keep several Task views.

### Before a task is saved

The rule receives `projectId`, `priority` and `tags`, and whether the task has notes (`hasNotes`) and a due date (`hasDueDate`). It doesn't receive the title or the text of the notes. Tags arrive cleaned up and without duplicates, up to eight.

It returns a `decision`, which is `ALLOW` or `DENY`, and a short plain-text `message`.

- **`ALLOW`** lets the save continue. Daymark's own permission and validation checks still apply, so it isn't proof that the task was saved.
- **`DENY`** stops the save and keeps everything the person typed.
- **Anything else** also stops the save, but Daymark doesn't report it as a denial by the rule. This covers a rule that can't run, bad output, cancellation, a timeout, a changed approval or selection, and data that changed since the rule read it.

If no rule is turned on, tasks save normally. A selected rule that can't run is never treated as "no rule".

Daymark reads the rule's facts again inside the saving transaction, just before it inserts the task. The rule itself never runs while that transaction is open. It can't write, and its reads don't trigger other rules.

The check applies to tasks created by people and by other rules. When a rule's own task is blocked, the outcome is `TASK_INVALID` with effect `NONE`. If the check was unavailable, it is `TRANSIENT_FAILURE` with effect `NONE`. A saved receipt is always replayed before any new check, and a task that was already saved wins over a later denial.

### After a task is saved or completed

The task and the record of the event are saved together. The rule runs after that.

Daymark publishes these operations:

| Operation | What it does |
| --- | --- |
| `tasks.get@3` | Read a task the person can see |
| `tasks.openMatch@1` | Check for an open task with an exact title in one project |
| `tasks.create@2` | Create a task with a title and optional notes, tags, priority and due time |
| `tasks.update@1` | Change the triggering task's tag, priority or due time, leaving omitted fields alone |

Things to know:

- The title check describes the moment it ran. Another action can still create a task with the same title.
- Due times count elapsed hours from the event. Adding 168 hours is exact, even when daylight saving changes.
- Each text value written in a rule is limited to 256 UTF-8 bytes. Daymark's own title and tag limits also apply.
- A task created by a rule doesn't start another rule for new tasks. If a person later completes it, a completion rule runs as usual.

<a id="what-the-operations-mean"></a>
## Telling the assistant what the operations mean

The published model lists events and operations. It doesn't say, for example, that a blocked completion never starts the rule for completed tasks. Daymark states such facts in [`src/host-semantics.mjs`](../src/host-semantics.mjs), in Keir's [host semantics](https://github.com/rore/keir-core/blob/main/docs/specs/host-semantics.md) format. It has one document for Personal and one for Team.

- **Facts only.** It never suggests a rule or tells the assistant how to answer.
- **Not described, not offered.** An event or operation without a description is hidden from the assistant.
- **Saved with each proposal.** Daymark keeps the version and a digest of the exact text.
- **When a guarantee changes,** raise the version and say which earlier versions still hold. Daymark then refuses to approve or turn on an affected version, and [lists those still in use](running.md#upgrade-when-a-rules-meaning-changed) at startup. Rules that are already on keep running.

## From a request to a running rule

<a id="authoring-service"></a>
Personal and Team projects use the same assistant.

1. **Send.** Daymark sends the message to the AI provider with the discussion so far, the published operations and [what they mean](#what-the-operations-mean), and the saved draft it may build on. A proposal that wasn't saved is included as `unsavedProposal`, for reference only.
2. **Answer or propose.** The assistant can ask a question (`ask_clarification`) or offer a proposal (`prepare_candidate`). A proposal contains the agreed behavior, the complete source and the examples. Daymark checks it before showing it, and saves nothing:
   - It compiles the source and writes what the rules do, from the source and [the declared meanings](#what-the-operations-mean). If it can't describe a rule completely, there is no proposal.
   - It runs the examples on synthetic tasks. Expected results stay fixed. If the only failures are known differences in unchanged examples of the saved version, the assistant may replace just those examples to reflect the new request.
   - It runs the examples on altered copies of the rules, such as one that never refuses. At least one example must show a different result when a refusal or action is removed. If Daymark can't establish that difference, it withholds the proposal. It shows any other gaps, including checks that could not finish.
   - **Changed examples** lists every saved example that changed or is gone. The page shows examples with the readable names from `daymarkExampleWords` in [`src/feasibility-catalog.mjs`](../src/feasibility-catalog.mjs). The saved examples and the assistant keep the exact names.
   - For **What changes**, [the server](../src/shared-completion-authoring.mjs) checks that the proposal still refers to the current draft. It describes that draft and the proposal with the same vocabulary and names. If the descriptions are available and the proposal still reads as shown, [the page](../src/web/rule-changes.ts) compares them. Otherwise it reports **Comparison unavailable**. This comparison leaves the saved review and confirmation checks unchanged.

   Each **Send** uses at most two AI requests. The second can correct a specific error, add missing examples or replace the conflicting saved examples. It can do only one of these.
3. **Confirm and check.** Daymark saves those exact compiled rules as one revision, then runs the examples against synthetic tasks. It doesn't call the AI or compile again. If the membership, draft, selection or published operations changed since the proposal, nothing is saved. A failed check doesn't undo the save.
4. **Approve.** The person approves that revision and its results.
5. **Turn on.** This is a separate choice. From then on, matching task events use the rule, with no AI request.

The assistant has no tool to save, simulate, approve, turn on or change a task. A valid proposal doesn't prove that it matches what the person meant. That's why the examples and the approval exist.

Studio shows the assistant's own text as a summary, and next to it what Daymark derived from the rules. The derived text is the one to rely on.

Repeating a request reads its first result. It doesn't call the AI or save again.

## Running a rule safely

For an event after a task is saved or completed:

1. Daymark saves the event with its owner, time, approved rule, versions and duplicate-prevention key.
2. It prepares the exact approved artifact.
3. It claims the event. An event is claimed only once.
4. It runs the rule with fresh details of the person, event, key and deadline.
5. Each operation checks permission and the deadline again before doing sensitive work and before saving.
6. A created or changed task and its receipt are saved together.

If something goes wrong:

| Situation | What happens |
| --- | --- |
| Something needed is missing before the claim | The event waits |
| Daymark stops after the claim | The event is never run again |
| The rule is turned off or deleted | Waiting events are cancelled for good, even if the rule is turned on again |
| The result of a write isn't known | It stays unknown until Daymark reads the saved receipt |

The whole operation has one second. A check that runs inside another rule's write gets 100 ms less, so Daymark has time to validate and save. That's a setting, not a promise about speed.

Turning the same rule on again needs the exact version, passing evidence and approval from before, and the selection its own stop left behind. If another rule was selected in between, even briefly, the old choice is refused. If the version's evidence no longer matches the current app, a recheck saves a new version with the same artifacts and tests it. That version needs its own approval. A permanently stopped version can't be rechecked.

Passing the examples and being approved don't prove that Daymark's real services work. Those guarantees have their own [tests](../tests/README.md).

<a id="task-views"></a>
## Task views and previewed changes

A [saved Task view](ai-authoring.md#use-a-saved-task-view) runs a [read-only evaluation](https://github.com/rore/keir-core/blob/main/docs/specs/host-model-binding.md#read-only-evaluation) for each task the person can see. The rule answers for one task: show it or not, in which section, and why. Then the SDK's [collection functions](https://github.com/rore/keir-core/blob/main/authoring-sdk/README.md#show-a-saved-view) group, sort and limit the tasks.

A task that couldn't be checked is reported, never silently hidden. If some tasks are missing, the view says that its counts and top results aren't final.

Search terms, the match mode and similar values are the rule's [settings](https://github.com/rore/keir-core/blob/main/docs/specs/configured-settings.md). Changing them keeps the compiled rule and needs no AI. Daymark checks the new values against the expected results and asks for approval again. Restoring an earlier approved view reuses its revision and approval.

[Tag preview](running.md#preview-and-apply-tag-changes-on-disposable-data) uses the SDK to [show exact changes and then apply them](https://github.com/rore/keir-core/blob/main/authoring-sdk/README.md#preview-changes-and-apply-them). It runs the rule on a copy of the selected tasks, so nothing real changes. An incomplete or outdated preview can't be applied. Applying is off unless you start Daymark with it, and needs a separate confirmation of the exact tasks and versions. Each change and its receipt are saved together. After a lost reply, Daymark looks for the receipt or closes that attempt. It never tries the same change again.

<a id="team-projects"></a>
## Team rules: several rules as one mini-app

In a Team project, one customization can have a rule for each of four moments. Keir calls such a set a [mini-app](https://github.com/rore/keir-core/blob/main/docs/mini-apps.md). Daymark tests, approves and turns on the whole set together.

This section looks inside the camera loan from the [Team walkthrough](team-walkthrough.md).

### The three rules

Each rule is a separate Keir extension with its own published model.

| Moment | Entrypoint | What the loan rule does |
| --- | --- | --- |
| Before a task is saved | `TaskBeforeCreate` | Not used here |
| After a task is saved | `TaskCreated` | Creates **Return check**, linked to the loan |
| Before a task is completed | `TaskBeforeComplete` | Reads the linked task, then allows or denies |
| After a task is completed | `TaskCompleted` | Creates **Clean and reshelve** |

`TaskBeforeComplete` exists only in Team projects.

### How two rules are linked

The rules don't call each other or share variables. They meet in Daymark's data.

The first rule names the loan as the parent of the new task. This is the step the assistant wrote:

```yaml
- id: returnCheck
  call: tasks.create
  when: isLoan
  args:
    projectId: {cel: task.projectId}
    title: {literal: Return check}
    assigneeId: {literal: sam, type: UserId}
    parentTaskId: {cel: input.taskId}
```

Later, the completion rule asks Daymark for the task that this loan's first rule created:

```yaml
- id: linked
  call: tasks.linkedTask
  when: isLoan
  args:
    parentTaskId: {cel: input.taskId}
    originEventId: {cel: input.creationEventId}
- id: linkedDone
  let: {cel: "isLoan ? linked.status == 'COMPLETED' : true"}
```

`tasks.linkedTask` returns `OPEN`, `COMPLETED` or `MISSING`. It doesn't search by title, so another task called **Return check** can't be mistaken for this one.

How does the assistant know that these two operations belong together? Daymark says so in the `relationships` part of its [semantics document](#what-the-operations-mean): a task created with `parentTaskId` is the one that `tasks.linkedTask` reads.

### What happens in Daymark

1. **Someone adds the loan.** Daymark saves the task together with a record of the exact rule version that is on. That task uses this version from then on.
2. **`TaskCreated` runs once.** The new task, its link and its receipt are saved together.
3. **Someone completes the loan.** Daymark runs `TaskBeforeComplete` from the saved version, before it opens the saving transaction. Inside the transaction, it reads the loan and the linked task again. If either one changed, the loan stays open and the person is asked to try again.
4. **After the loan is completed,** `TaskCompleted` runs once.

A task created by a rule starts neither `TaskCreated` nor the two completion rules. So **Return check** can't start a chain of more checks.

### If something fails

| What fails | What happens |
| --- | --- |
| Creating **Return check** is refused and no task was created | The loan stays open. If Tasks offers **Save replacement linked task**, a project admin can save a replacement. Daymark checks it against the loan’s pinned save rule. The failed attempt stays recorded and does not run again. The loan’s completion rule then reads the replacement |
| Daymark can't tell whether **Return check** was created | The loan stays open until the saved receipt answers it |
| The completion rule, or reading the linked task | The loan stays open. An error never counts as "allow" |
| The last rule | The loan stays completed. The rule isn't run again |

### Rules about the rules

- Only project admins can create, approve, turn on and turn off rules. Members can read the ones in use.
- Turning rules on or off affects only tasks added later.
- A new version has rules for the same moments as the version it replaces. To use other moments, turn the current one off and start a new discussion.
- An admin can revoke a version permanently. It then can't act again, even for tasks that already use it. Unfinished tasks that use it can no longer be completed.

## Example results and real results

These are different records and are never mixed.

**Example results** compare what should happen with what the simulator did. The expected result is written before the run and saved separately from the actual one.

- `CONFIRMED` means the simulator created or changed the task.
- `NONE` means nothing was changed.
- `UNKNOWN`, or no result, means that it isn't certain.

An example can pass when it expects an unavailable check or an unknown write. That never allows a real save, and the write is still shown as unconfirmed.

An approval stays tied to the exact results it was based on (`approvedEvidenceId`), even after a newer check.

**Real results** come from Daymark's own receipts. Looking at a result never runs the rule or retries the write.

A rule that returns `CREATED` isn't proof of a task. Daymark links to a task only when the receipt says `SUCCESS` with effect `CONFIRMED` and the person can open that task. If a later look confirms the task, both records stay visible: the original `UNKNOWN` and the later confirmation.

If the result is unknown, a task may exist. Don't complete the original task again to retry.

## Versions, history and permissions

- Each customization has its own identity, draft, permanent revisions and discussion. It belongs to one person. Once a rule is saved, it can't silently switch to a different moment.
- A browser request names the exact revision and selection it saw. It can't supply the owner, the compiled rule or a passing result. Daymark checks everything again on the server.
- Every new revision needs its own check, approval and activation.
- Daymark compiles only against models it holds itself. It doesn't guess the format or fall back to another compiler.
- Updating Daymark or Keir doesn't recompile saved rules.
- Editing starts from the saved draft. The rule in use doesn't change until its replacement is turned on.
- If rules can't run at the moment, no rule can be turned on. Discussing, checking and approving still work.

## Limits and recovery

- Source, examples, results and AI requests have size limits. Results that are too large or incomplete are rejected, not shortened.
- After a restart, nothing is sent, compiled or run again by itself.
- After a lost reply, read the first result before trying again.
- Cancelling can't undo something that was already saved. Deleting a rule turns it off, but keeps its receipts.
- The tests cover a crash of the process. They don't prove that data survives a power failure.

## Related

[Package versions](package-provenance.md) · [Tests and what they prove](../tests/README.md) · [AI setup, costs and privacy](ai-authoring.md)
