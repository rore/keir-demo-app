<a id="customization-lifecycle-reference"></a>
# How Daymark uses Keir

This page is for developers. It shows how a real application, Daymark, connects Keir to its own data, permissions and screens. Read [Inside Keir](https://github.com/rore/keir-core/blob/main/docs/inside-keir.md) first if you want to know how Keir itself works.

It describes Personal customizations. Team projects add membership and saved rule versions; see [Rules in a Team project](team-rules.md) and [Inside the app](native-task-app-design.md#team-projects).

## Who does what

| Daymark, the host | Keir |
| --- | --- |
| Owns tasks, people and permissions | Defines the language |
| Publishes the operations a rule may use | Compiles a rule against those operations |
| Runs the assistant, the examples, approval and activation | Runs the approved compiled rule |
| Performs every read and write | Asks Daymark for each read and write |

The user's identity and the key that prevents duplicate writes always come from Daymark. They never come from the AI or the browser.

The same compiled bytes run in examples and in real use. Only the services behind them differ.

A rule has fixed limits and can make at most one change. It can't call arbitrary URLs, scripts or SQL, schedule work, wait or retry. Adding an operation means changing Daymark's published model and testing it. There is no manual editor for source or examples.

## The three moments when a rule can run

Each person can turn on one Personal rule for each moment.

| Moment | What the rule can do | If the rule can't run |
| --- | --- | --- |
| Before a new task is saved | Read, then allow or block | The task isn't saved |
| After a new task is saved | Read, then create one task or update the new one | The task stays saved |
| After a task is completed | Read, then create one task or update the completed one | The task stays completed |

<a id="checks-before-adding"></a>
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

## From a request to a running rule

<a id="authoring-service"></a>
Personal and Team projects use the same assistant.

1. **Send.** Daymark sends the message to the AI provider with the discussion so far, the published operations, and the saved draft it may build on. A proposal that wasn't saved is included as `unsavedProposal`, for reference only.
2. **Answer or propose.** The assistant can ask a question (`ask_clarification`) or offer a proposal (`prepare_candidate`). A proposal contains the agreed behavior, the complete source and the examples. Daymark compiles the source and validates the examples straight away. It allows one correction of a mistyped value, which can't change the behavior or the examples.
3. **Confirm and check.** Daymark saves those exact compiled rules as one revision, then runs the examples against synthetic tasks. It doesn't call the AI or compile again. If the membership, draft, selection or published operations changed since the proposal, nothing is saved. A failed check doesn't undo the save.
4. **Approve.** The person approves that revision and its results.
5. **Turn on.** This is a separate choice. From then on, matching task events use the rule, with no AI request.

The assistant has no tool to save, simulate, approve, turn on or change a task. A valid proposal doesn't prove that it matches what the person meant. That's why the examples and the approval exist.

Descriptions of a proposal come from the compiled rule and Daymark's model. Parts that can't be described are marked partial or unavailable.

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

Passing the examples and being approved don't prove that Daymark's real services work. Those guarantees have their own [tests](../tests/README.md).

<a id="expected-observed-and-real-effects"></a>
## Example results and real results

These are different records and are never mixed.

**Example results** compare what should happen with what the simulator did:

| Field | Meaning |
| --- | --- |
| `reports[].report.scenario.proposal` | The made-up task before saving: project, priority, tags, and whether it has notes and a due date |
| `reports[].report.scenario.task` | The made-up task that triggered the rule: title, status and project, when available |
| `reports[].expected.consumption`, `reports[].report.consumption` | Expected and actual result of a check: `ALLOWED`, `DENIED` or `BLOCKED`, with its decision and message when available |
| `reports[].expected.createdTasks` | Tasks that should be created. An empty list means none. `null` means the result is expected to be unknown. If it's missing, the example can't support an approval |
| `reports[].report.observed` | What the simulator did. `CONFIRMED` supports a preview of the task. `NONE` with an empty list means nothing was created. `UNKNOWN` or missing means it isn't certain |
| `reports[].report.status`, `mismatches` | The result, and any differences |
| `approvedEvidenceId` | The results that the current approval is based on, even if newer ones exist |
| `selection.approvedEvidenceId` | The same for the rule in use, or `null` if there are none |

An example can pass when it expects an unavailable check or an unknown write. That never allows a real save, and the write is still shown as unconfirmed.

**Real results** come from Daymark's own receipts:

- `GET /api/tasks/:id/reaction` reads the status. It never starts or repeats a rule.
- `POST /api/tasks/:id/reaction/reconcile`, with an empty object, reads the saved receipt again. It records when it looked. It doesn't change the original outcome or retry the write.

A rule that returns `CREATED` isn't proof of a task. Daymark links to a task only when the receipt says `SUCCESS` with effect `CONFIRMED` and the person can open that task. If a later look confirms the task, both records stay visible: the original `UNKNOWN` and the later confirmation.

If the result is unknown, a task may exist. Don't complete the original task again to retry.

## Versions, history and permissions

- Each customization has its own identity, draft, permanent revisions and discussion. It belongs to one person. Once a rule is saved, it can't silently switch to a different moment.
- A browser request names the exact revision and selection it saw. It can't supply the owner, the compiled rule or a passing result. Daymark checks everything again on the server.
- Every new revision needs its own check, approval and activation.
- Daymark compiles only against models it holds itself. It doesn't guess the format or fall back to another compiler.
- Older rules and receipts keep their original versions. They aren't recompiled. [Package versions](package-provenance.md) lists what each one uses.
- Editing starts from the saved draft. The rule in use doesn't change until its replacement is turned on.
- Renaming changes only the name. A rename based on an old name is refused.
- If rules can't run at the moment, `executionAvailability` says why. Turning on and going back to an earlier version are disabled, but discussing, checking and approving still work. `selection.eligible` reflects this too.
- Older advice conversations, scripted examples and their approvals can be read but not continued.

A new message to an earlier-format discussion is refused, and its unconfirmed proposal can't be confirmed. Start a new customization instead.

<a id="delete-and-recover"></a>
## Deleting a customization

Deleting asks for the exact name, draft version and selection.

| Case | Result |
| --- | --- |
| It is the rule in use | It is turned off in the same step |
| The assistant is still working | `409 CUSTOMIZATION_BUSY`. Stop it, wait, then confirm again |
| The confirmation is out of date | `409` |
| It belongs to someone else | `404` |
| The same delete is sent again | The first receipt is returned |
| An old create or message request is retried | `410 CUSTOMIZATION_DELETED`. Nothing is created or sent |

The item disappears from the app. Its records stay in the database, including discussions and spending. Deleting isn't a permanent wipe or a refund.

## Conversations and unsent text

- Each customization has one conversation. Opening it or reading older messages never contacts the AI.
- Unsent text stays with its customization in the same browser tab and sign-in. It's never sent automatically. If the tab can't store it, Studio keeps it in memory and says that it won't survive a reload.
- Long discussions can leave out older messages when sending. They aren't deleted.
- Every request to the provider passes a check and a spending reservation. One turn renews its context at most four times, and stops earlier if nothing changes.

## Limits and recovery

- Source, examples, results and provider requests all have size limits. Results that are too large or incomplete are rejected, not shortened.
- Compiling, simulating, authoring and running have separate limits on time and parallel work.
- After a restart, interrupted authoring is marked as interrupted. Nothing is sent, compiled or run again.
- Cancelling can't undo something that was already saved.
- After a lost reply, read the original request's result before trying again. Reloading the page never repeats a paid message, a compile or a write.
- The tests cover a crash of the process. They don't prove that data survives a power failure.

<a id="upgrade-an-earlier-database"></a>
## Upgrading an older database

Back up first, keep the matching old app with that backup, and practise on a copy. [Back up and restore](running.md#reset-and-restoration) explains how.

**From an earlier Keir 2 version:** rules that run after an event stay turned on. The check before saving is added, turned off.

**From Keir 1:**

1. Use the old app until its waiting work has finished. The upgrade refuses to run while a waiting event hasn't been permanently cancelled.
2. Upgrade. All rules start turned off, and the old selections can no longer be used.
3. Create, check, approve and turn on new versions.

Old source, results, events and receipts stay readable. Started or uncertain work can still be looked up. To go back, open the backup with the old app in a separate folder. Anything saved after the backup isn't in it, so review that before replacing a newer database.

<a id="package-and-verification"></a>
## Related

[Package versions](package-provenance.md) · [Tests and what they prove](../tests/README.md) · [AI setup, costs and privacy](ai-authoring.md) · [Proposal for a reusable Studio](studio-embedding.md)
