# Create and change customizations

How to describe a rule, what a rule can do, and how to set up the AI provider. To see it with screenshots first, follow the [walkthrough](customization-walkthrough.md).

You need [Java 21 and a provider key](../README.md#turn-on-the-ai-assistant). Tasks and saved work are available without AI.

## Create or change a rule

1. In **Customizations**, choose **New customization**.
2. Describe what you want and choose **Send**. The assistant can answer, ask a question or make a proposal. A proposal with several rules can take a minute or more. While you wait, Studio shows the current step and the time so far. You can **Stop this request**, or leave the page and come back.
3. Read the proposal, next to the conversation. If a rule is already on, **Proposal** and **Live (version 2)** switch between the new rule and the one in use. **What it does** is written by Daymark from the rules themselves, so rely on that. The assistant's summary can be wrong. **What changes** describes both versions in today’s words. For example, changing only a follow-up title leaves the tag condition out of the comparison. The saved version keeps its original wording. If you see **Comparison unavailable**, read both versions before confirming. **The examples don’t test this** lists parts that no example tests. To change anything, send another message.
4. Choose **Confirm and check**. This saves the proposal and tries it on made-up tasks. It doesn't contact the AI provider or change your tasks.
5. If the examples match, choose **Approve this draft**.
6. Choose **Turn on** when you want the rule to run.

These are the separate decisions for a task-event rule. A draft that fails its check can't be approved. A saved Task view also offers a shortcut to use a checked version right away.

To stop a rule, choose **Turn off**. To use the same version later, choose **Turn on again**. If something it depends on changed in between, choose **Check this version again** first, then approve it again. Neither step uses the assistant.

If Studio doesn't offer that check, for example because a different rule is on now, send a new request instead.

A Personal rule works in all your Personal projects. You can have one on for each moment: before a task is saved, after it's saved, and after it's completed. To use a different rule for the same moment, change the one that's on, or turn it off first.

In a Team project, every discussion works on the project's latest saved version. **History** opens an older discussion as read only, and its proposals can't be confirmed. If you choose **Resume this discussion**, your next request also starts from the latest saved version, even if that discussion was about a different rule. The one exception is a **New discussion** when a rule was turned off and nothing is on. It starts without any earlier rule until it saves a draft of its own.

If an earlier proposal was never saved, open its discussion and choose **Resume this discussion** if needed. Choose **Prepare again** when it appears beside the proposal. Daymark checks the retained rule and examples against the current project without sending another AI request. Review the fresh proposal before choosing **Confirm and check**. The active rule stays in use until you approve the new draft and choose **Turn on**.

<a id="team-projects"></a>
### In a Team project

A Team rule applies to everyone's tasks in the project. One request can produce several rules that work together. The [Team walkthrough](team-walkthrough.md) shows an example. The steps are the same, but only project admins can take them. If the project already has a draft, discussion or rule, the button says **Open Studio**. Other members can open **Customizations** to read the rules in use.

- **Each task keeps the rule that was on when it was created.** Turning a rule on or off affects only tasks created later.
- **To block a rule for existing tasks too, revoke it:** in Studio, open **More → Advanced: emergency revocation**. Match the version with **Rule version for this task** in an affected task's details.

> **Revoking can't be undone.** Unfinished tasks that use that version can no longer be completed.

## Use a saved Task view

A Task view shows existing tasks from your Personal projects. It can group or order them, or leave some out. It doesn't edit them.

1. In **Tasks** in a Personal project, open **Task view**. Name your first view and choose **Set up task view**. If you already have a view, choose **New task view**.
2. In Studio, try asking: “Show my open tasks in one section. Put titles containing the whole word renewal or proposal first, ignoring case. Sort by title within the matches and within the other tasks. Hide completed tasks. Let me change the search terms and match mode later.”
3. Choose **Check and preview** to check the examples and see the result on your tasks. Choose **Use this view** to put the checked version in use, or **Save for later** to leave Live alone. You can also save a draft, check, and approve it separately before use. Switch among approved views with the **Task view** picker. Under **View options**, **Compare Live and Draft** is available when both exist.

Choose **Edit in Studio** to ask the assistant to change how the view works. To change an existing setting without AI, use **View options → Edit view settings**.

For example, on the rank-by-title view, choose **Add search term**, enter `contract`, then choose **Check settings**. Give the expected answers for any examples Daymark asks you to check. Review the changes before choosing **Use this view**. Change **Match mode** to **Substrings** to put `Review proposals` among the matches as well. Both edits keep the same compiled rule and check the new settings.

To undo a settings change, open **View options → Restore previous view** on the view in use. Check the version shown, then choose **Restore this view**. Restore reuses that exact saved version and its approval without AI. It leaves your draft saved. If a decision's reply is lost, choose **Check saved work** before trying again.

## What a new rule can do

| When | The rule can |
| --- | --- |
| Before a task is saved | Allow the save, or block it with a message. It can use the project, priority and tags, and whether the task has notes or a due date. It can't read the title or the text of the notes. It can check whether the project has an open task with one exact title that you name. |
| After a task is saved or completed | Read that task and check for one exact open title. Then update that task, or create one follow-up. |
| Before a Team task is completed | Allow or block completion, based on the status of its linked task. |

- **An update** can set the priority, set or clear the due date, and add one tag.
- **A follow-up** can have a title, notes, priority, tags and a due date. In a Team project it can also have an assignee and a link to the original task.
- **Title checks** depend on upper and lower case. They don't guarantee that a title stays unique.

A new rule can't send email, run at a set time, edit other tasks or read another project. If part of your request isn't possible, the assistant should say so and ask before proposing something smaller.

<a id="update-the-task-just-saved-or-completed"></a>
### Try asking

- "When I complete a task tagged intake, set its priority to high, clear its due date, and add ready."
- "After completion, create a follow-up unless the task has the exact tag `archived`."
- "Block saving if the task is high priority or an open task in this project is titled exactly 'Receiving paused'."

Check that the examples show each condition making a difference by itself. For an **or** rule, look for one example for each side and one for neither.

## If something is unclear or a reply is lost

| What happened | Choose |
| --- | --- |
| A sent message got no reply | **Check saved result** or **Check saved work**. Studio shows these only when something is unclear |
| **Confirm and check** got no reply | **Check saved work**. The draft can be saved even if its check couldn't run |
| Studio says a proposal can no longer be confirmed | Use **Prepare again** if offered. Otherwise use **Use my last message again** or write a new request. Choosing **Send** makes a new AI request |
| Turning off or revoking a Team rule got no reply | **Check saved action** |
| A saved version's check didn't finish | **Check this version**, then approve it |
| Studio says that what this version relies on has changed | **Check this version again** if Studio offers it. Otherwise send a new request, then review and check the new proposal. A rule that is already on keeps running |
| A rule ran, but its result is uncertain | Open the original task, then **Check what was saved** (Personal) or **Check again** (Team). Don't complete the task again |

Checking a version runs its saved examples on made-up tasks. Apart from that and sending a new request, these only read what was saved. They don't send your message or run the rule again, and they don't confirm what the provider charged.

## Older saved work

Older rules and discussions stay readable, and rules that are on keep running. If Studio doesn't let you continue one, start a new customization.

## Configure a provider

In Studio, choose **Configure** the first time, or **Assistant settings** later. Choose a provider and enter your API key. Saving doesn't contact the provider, so it doesn't test the key. Enter the full key each time you save.

| Provider | Model | Environment variable for the key |
| --- | --- | --- |
| `openai` | `gpt-5.6-terra` | `OPENAI_API_KEY` |
| `anthropic` | `claude-haiku-5-5` | `ANTHROPIC_API_KEY` |

**Limit your spending.** Enter an amount in USD, or leave it blank for no limit in Daymark. All demo users share it. The provider charges you either way.

**Protect the key.** It's saved unencrypted in `ai-authoring.json`, in the app's data folder (`.data/` by default). Only your computer account and folder permissions protect it (file mode `0600` on macOS and Linux, the folder's permissions on Windows). Git ignores the file. Keep that folder out of shared backups and exports, and never put a key in a chat, screenshot or log.

Open **Assistant settings** again to change the provider, key or limit. The change applies to everyone who uses this demo, from the next message anyone sends. Discussions and customizations stay. If you change the provider, the next message in a discussion can also send its recent messages to the new provider. Wait for any running request to finish before saving. If saving gets no reply, enter everything again only if you want to retry.

### Use environment variables instead

Set `KEIR_AI_PROVIDER`, `KEIR_AI_MODEL`, the key from the table and, optionally, `KEIR_AI_MAX_USD`. `.env.example` lists them all, but Daymark doesn't load that file for you.

Settings saved in the app win over environment variables. If the saved file is damaged, the assistant stays off; Daymark doesn't fall back to the environment.

The assistant's instructions come with Daymark. To load the same files from another folder, set `KEIR_PREPARATION_PACKET` to it. If the files there differ, the assistant stays off. Tasks and existing customizations keep working.

## What is sent to the provider

**Sent with each message:**

- the Keir authoring instructions, which are the same for everyone
- your message and the current discussion, up to a size limit
- the events and operations Daymark makes available in this project, and what they mean
- the saved draft and your latest unsaved proposal, if there are any
- in Team projects, member IDs and roles

**Not sent:** your task list, task notes, real task results, sign-in cookies, or protected values such as the user a rule runs as. A draft made in an earlier format isn't sent either, nor is its discussion.

Your messages and saved names are treated as data. They can't give the assistant permission to do anything. How long the provider keeps what it receives depends on your account with them, so leave out private information that isn't needed.

## How the spending limit works

Before each request, Daymark holds the most that the request could cost. When the provider reports the actual usage, Daymark records an estimate and releases the rest. If the reply is interrupted or can't be priced, the full amount stays held. The limit has to cover both the estimates and the holds.

For OpenAI, the hold is $0.485376. That covers 135,168 input tokens at the cache-write rate and 12,288 output tokens, with 30-minute prompt caching.

**Assistant settings** shows estimated spending and held amounts separately. Neither is an invoice. Resetting the demo or changing settings doesn't give the allowance back. Older holds without reported usage stay held, some with an extra amount for cache pricing that was missing at the time.

Prices can change: [OpenAI model](https://developers.openai.com/api/docs/models/gpt-5.6-terra) · [OpenAI caching](https://developers.openai.com/api/docs/guides/prompt-caching) · [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)

<a id="how-daymark-runs-the-assistant"></a>
For how it works inside, see [How Daymark uses Keir](read-extension-lifecycle.md#authoring-service).
