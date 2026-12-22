# Personal walkthrough: create a follow-up when a task is completed

Maya wants completed tasks tagged **ready** to leave her a new **Follow up** task. This tour follows the request to its saved result without running the app. For a shared project, see [Team Studio](native-task-app-design.md#author-a-team-customization).

The screenshots show the app with fictional, disposable data. The assistant's reply is scripted; compilation, checks, approval, activation and the task changes are real. No paid AI requests were made for this tour.

To try it yourself, [run Daymark locally](../README.md#run-locally), have **Java 21** available, choose **Maya**, [stage the Keir authoring packet](../README.md#how-it-works) and [configure an AI provider](ai-authoring.md#configure-a-provider). Provider requests can incur charges, and the conversation may differ.

## 1. Describe the change

Open **Customizations** → **New customization**, enter the request below and choose **Send**. The assistant can ask a question first. You can also ask questions without requesting a rule.

> When I complete a task tagged ready, create a task titled Follow up in the same project.

## 2. Read the proposal

Read **Agreed behavior** and **Outside this rule**. Open **Expected examples** to see what should happen for a matching task and for one that does not match. **Programs** shows the exact Keir source. Nothing is saved or on yet.

![A proposal marked Not on, with the agreed behavior, what stays outside the rule, and a Confirm and check button.](images/walkthrough/01-proposal.png)

To change something, send another message. Each new proposal replaces the previous one.

## 3. Confirm and check

Choose **Confirm and check**. Daymark saves this exact proposal as a draft and runs its examples in an isolated copy. It makes no AI request, and **your tasks are unchanged**.

Open **Checked examples** and compare **Expected** with **Observed** at each step. If an example does not match, the draft cannot be approved.

![A checked draft. Completing the matching example task was expected to create Follow up, and did.](images/walkthrough/02-checked.png)

## 4. Approve, then turn on

Choose **Approve this draft** when the checked behavior is what you want. This records your agreement to this exact version. It does not turn the rule on.

![The approved draft, marked Approved · Off, with a separate Turn on button.](images/walkthrough/03-approved.png)

Choose **Turn on** to use it for future completions. Earlier completions are not replayed. If a different customization already uses the same event, turn that one off first.

## 5. Complete a matching task

Return to **Tasks** and select **The spring collection**. Choose **Details**, add **Send the final collection preview** with the tag **ready**, then select its completion circle. Daymark runs the approved Keir program for this event and saves the result through its own task service, with no further AI request.

![The completed collection-preview task shows Created “Follow up”, and Follow up appears under Open tasks.](images/walkthrough/04-runtime.png)

## 6. Open the saved result

Choose **Open task** in the outcome. **Follow up** is an ordinary saved task in the same project, ready to edit or work on.

![The saved Follow up task open in Task details, with Normal priority and empty optional fields.](images/walkthrough/05-saved-task.png)

A task without the **ready** tag completes and creates nothing. This rule does not check for an existing open **Follow up**, so each matching completion can create another.

## Changes and recovery

Opening a saved customization or earlier messages sends no AI request. To change a rule, send a new request in its Studio. The new version needs its own checks and approval, and the version already on keeps running until you turn the new one on.

An unknown effect means a task may already have changed. Use **Check result** before another action; do not complete the task again to retry. If a reply is lost while authoring, see [If a reply is lost](ai-authoring.md#if-a-reply-is-lost).

For saved evidence and native execution guarantees, see the [host integration reference](read-extension-lifecycle.md).

## More examples

Use the same steps for these rules. Each has its own checked version; approving a rule never turns it on.

### Avoid another follow-up

> When a high-priority task is completed, check for an open task titled Follow up in the same project. Create one only if none is open. Other priorities should do nothing. If the check is unavailable, create nothing.

Look for these cases before approving it:

| Situation | Expected behavior |
| --- | --- |
| High priority, no open Follow up | Look for a match, then create Follow up. |
| Same situation with an open Follow up | Look for a match; create nothing. |
| Normal or low priority | Skip the lookup and create nothing. |

Turn it on. Add and complete a High-priority task, then inspect **Customization outcome** and **Open task**. Completing another while Follow up is open creates nothing. Completing the Normal-priority follow-up itself does not match this rule.

This demonstrates using an operation's returned answer in a condition. Skipping a lookup supplies no answer, and a failed lookup is not evidence that no match exists. The title match is exact and case-sensitive. It is a snapshot, not a uniqueness reservation: simultaneous eligible completions can both create follow-ups.

### Require notes for many tags

> Before saving a new task with more than three tags, require notes.

This rule uses list counting and integer comparison from [Core 0.5.0](https://github.com/rore/keir-core/releases/tag/v0.5.0). It counts the list the host supplies, not a database total. See [package provenance](package-provenance.md) for the exact dependencies and the [Core examples](https://github.com/rore/keir-core/blob/main/examples/numeric/README.md) for Decimal calculations and rounding.

| New task | Expected decision |
| --- | --- |
| Up to three distinct tags, no notes | Allow normal saving checks to continue. |
| Four through eight tags, no notes | Ask for notes; save nothing. |
| Four through eight tags, non-whitespace notes | Allow normal saving checks to continue. |

Daymark trims, normalizes and lowercases tags before counting distinct values: `Client, client, REVIEW, internal` counts as three. Whitespace-only notes do not count. The app's own eight-tag maximum still applies; nine distinct tags fail native validation before the rule runs.

After reviewing the examples, approve and separately choose **Turn on**. In **Tasks → Details**, submit four tags without notes. Your entries stay in the form. Add notes and submit the correction to save once. Quick-add and Enter use the same check. It applies to future creation, including automation, not to later edits of existing tasks. An allowed check still needs native permission and validation; it is not a save receipt. After a lost response, check the original attempt before creating another.

## About these examples

The screenshots use a scripted assistant reply with the real compiler, checks and native services. Automated checks for the two rules above start from saved rules. They do not establish live-model compatibility. [Screenshot provenance](images/walkthrough/provenance.md) records the images; [verification](../tests/README.md) describes test boundaries.
