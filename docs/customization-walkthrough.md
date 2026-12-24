# Walkthrough: from a request to a running extension

Maya uses Daymark, a small task app. She wants a follow-up task whenever she completes a task tagged **ready**. Daymark has no setting for that, so she describes the behavior she wants.

You don't need to install anything to read along.

## 1. Describe the behavior

Maya opens **Customizations**, chooses **New customization** and types:

> When I complete a task tagged ready, create a task titled Follow up in the same project.

## 2. Read the proposal

The AI assistant turns the request into a Keir extension, using only what Daymark exposes. Keir's compiler checks it. Maya sees a proposal that says what the rule will do and what it will leave alone.

![The proposal: what the rule does, what it leaves alone, and a Confirm and check button.](images/walkthrough/01-proposal.png)

Nothing is saved yet. If something is wrong, Maya can simply reply, for example "same, but only for high-priority tasks".

## 3. Check it

Maya chooses **Confirm and check**. Daymark runs the compiled extension on made-up tasks:

| Example | What should happen |
| --- | --- |
| Complete a task tagged **ready** | A **Follow up** task appears |
| Complete any other task | Nothing |

Her real tasks aren't touched. If an example goes wrong, the rule can't be approved.

## 4. Approve it, then turn it on

These are two separate choices. **Approve this draft** means "yes, this is what I want". **Turn on** means "start using it now".

![The approved rule, still off, with a Turn on button.](images/walkthrough/03-approved.png)

## 5. Use it

Maya completes a task tagged **ready**. **Follow up** appears in her list, and the completed task shows what the rule did.

![The completed task shows that it created Follow up, which is now in the task list.](images/walkthrough/04-runtime.png)

**Follow up** is a normal task. She can edit it, complete it or give it a due date.

The Keir runtime ran the approved extension, and Daymark's own task service created the task. No AI request was needed.

## Try it yourself

1. [Run Daymark](../README.md#run-locally). Install Java 21 too, for the Keir compiler.
2. [Turn on the assistant](../README.md#turn-on-the-ai-assistant). Without this step, you can use Daymark but not the assistant.
3. [Connect an AI provider](ai-authoring.md#configure-a-provider). It may charge you for messages.

Here are two more rules to ask for:

<a id="avoid-another-follow-up"></a>
- **Only add a follow-up if there isn't one already.** "When I complete a high-priority task, create Follow up in the same project, but only if no open task has that title."

<a id="require-notes-for-many-tags"></a>
- **Ask for notes before saving.** "Before saving a new task with more than three tags, require notes."

<a id="changes-and-recovery"></a>
## If something goes wrong

- **You want to change the rule.** Send a new message. The current rule keeps working until you turn on the new one.
- **You want it to stop.** Choose **Turn off**. Tasks it already created stay. To use the rule later, choose **Turn on again**.
- **You aren't sure whether the rule worked.** Choose **Check result** on the task. Don't complete the task again.

*The screenshots are from the real app with made-up data. The assistant's reply was scripted. [Details](images/walkthrough/provenance.md).*
