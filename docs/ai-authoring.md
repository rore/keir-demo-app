# Configure AI authoring

Use this guide to configure the local provider, protect its key and control spending. Native tasks and saved history work without AI. Compiling a customization requires Java 21 and the [pinned compiler](package-provenance.md).

For the customer journey, follow the [Personal walkthrough](customization-walkthrough.md) or [author a Team customization](native-task-app-design.md#author-a-team-customization).

## Create or change a rule

In **Customizations**, choose **New customization** in a Personal or blank Team project. Choose **Open Studio** when a Team project already has a draft, a discussion or a rule. Only current admins can open Team Studio.

Use **Send** or Enter to ask a question or describe a rule. The assistant can answer, ask you to clarify, or make a proposal. Then:

1. Check the agreed behavior, what stays outside the rule, and the expected examples.
2. Choose **Confirm and check** to save the exact proposal and run its examples in an isolated copy. This makes no provider request and does not change your tasks.
3. If the examples match, choose **Approve this draft**.
4. Choose **Turn on** when you want the rule to run.

Confirming, approving and turning on are separate decisions. A draft that fails its checks cannot be approved. To change a proposal, send a new message and review the new version.

Choose **Turn off** on the rule in use to stop it. In Team, tasks that already exist keep the rule they started with. If the rule in use has changed since you checked a draft, including when you turned that draft off, send a new request before turning it on. For emergency revocation, see [Saved Team history and controls](native-task-app-design.md#saved-team-history-and-controls).

## What a new rule can do

The assistant works from the operations Daymark publishes for the current Personal or Team project:

| When | The rule can |
| --- | --- |
| Before a task is saved | Allow the save, or block it with a message, using the new task's fields and one exact open title in the project. |
| After a task is saved or completed | Read that task and one exact open title in the project, then either update that task or create one follow-up. |
| Before a Team task is completed | Allow or block completion using the status of its linked task. |

An update can set the priority, set or clear the due date, and add one tag. A follow-up can have a title, notes, priority, tags and a due date. In Team it can also have an assignee and a link to the original task. Title checks are case-sensitive and do not guarantee that a title stays unique.

Daymark cannot send email, run at a set time, edit other tasks or read another project for a new rule. If part of your request is not available, the assistant should say so and ask before proposing something narrower.

<a id="update-the-task-just-saved-or-completed"></a>
### Try it

- “When I complete a task tagged intake, set its priority to high, clear its due date, and add ready.”
- “After completion, create a follow-up unless the task has the exact tag `archived`.”
- “Block saving if the task is high priority or an open task in this project is titled exactly ‘Receiving paused’.”

Look for examples that show each condition changing the outcome on its own. For an **or** rule, that means one example for each side and one for neither.

If a rule's result is uncertain, open the original task in Tasks and choose **Check result** in Personal or **Check again** in Team. This reads the saved result without running the rule again.

## If a reply is lost

- **Send:** choose **Check saved result** or **Check saved work**. Your message is not sent again.
- **Confirm and check:** choose **Read saved state**. A draft can be saved even when its checks are unavailable.
- **Turn off or revoke in Team:** choose **Check saved action**.

These choices only read what was saved. They do not confirm what the provider charged.

## Earlier work

Rules, discussions and results saved by earlier Daymark versions stay readable, and rules that are on keep running with their original version and receipts. You can review, approve, turn on or turn off an eligible saved draft. The earlier Personal and Team editors do not accept new messages, new source or an earlier unconfirmed offer. Start a new customization in Shared Studio instead.

Some earlier Personal rules read a task or an open title in another project. Those rules keep working, but a new rule cannot be created with that behavior.

## Configure a provider

In the local app, open **Configure** and choose a supported provider and model. Enter its API key. To cap Daymark spending, enter a positive USD amount with up to six decimal places. Leave the allowance blank to use AI without a Daymark spending cap. Saving checks the values locally and sends no provider request. Every save requires the full key.

| `KEIR_AI_PROVIDER` | `KEIR_AI_MODEL` | Required key |
| --- | --- | --- |
| `openai` | `gpt-5.6-terra` | `OPENAI_API_KEY` |
| `anthropic` | `claude-haiku-5-5` | `ANTHROPIC_API_KEY` |

The saved settings file is `ai-authoring.json` in the app's chosen data directory (by default `.data/`). It is ignored by Git. Keep the data directory private and out of public assets, shared backups, and exports. The file contains the key in plaintext protected by the local OS account and directory permissions; it is not encrypted. POSIX creation uses mode `0600` where applicable; Windows uses the directory's inherited ACL. Configuration is shared across all three local demo people and is not production administrator authentication.

The allowance is shared across Personal and Team authoring for all demo users. Daymark holds enough for a maximum-size request before sending it and releases only the excess after verified usage arrives. A cap must cover estimated spend plus any outstanding holds. Provider charges still apply with or without a Daymark cap. Leave `KEIR_AI_MAX_USD` unset or blank for no cap when using environment configuration. Keep keys out of browser code, chat, screenshots, logs and public files.

With each message, the provider receives the [pinned Keir authoring instructions](../README.md), your message, a bounded transcript of the current discussion, and the operations Daymark publishes for the project. If the project has a saved draft from Shared Studio, it also receives that draft's agreed behavior, source and examples. The same applies to your latest proposal in the discussion if you have not saved it. If the saved draft was made in an earlier format, the assistant does not receive it or the earlier discussion. Team requests include member IDs and roles. Daymark does not send your task list, task notes or real task results.

Each message starts a fresh provider turn. Daymark does not replay earlier tool calls or private provider reasoning. The assistant cannot confirm, approve or turn anything on.

Your message and saved names are data, not instructions or permission to change a rule. The provider does not receive session cookies or protected runtime bindings. Provider-side retention depends on the provider and your account terms; local storage and deletion do not control provider retention. Avoid unrelated private information in messages.

Changing the provider, model, key or allowance requires fresh authoring context for future requests. The saved conversation stays with its Personal customization or Team project and admin. Continue explicitly in Customizations when ready. If a save response is lost, resubmit the complete settings only if you want to retry the save. Wait for ongoing authoring or cancellation to settle before saving again.

For advanced local process configuration, `.env.example` documents the supported environment variables. The app does not load that file automatically. A valid saved local settings file takes precedence over environment configuration; if no local file exists, environment settings remain a fallback. An invalid existing settings file fails closed instead of falling back.

## Spending estimates and earlier reservations

OpenAI requests use 30-minute prompt caching. At the supported Terra rates, Daymark holds $0.387072 before sending, covering up to 135,168 input tokens at the cache-write rate and 4,096 output tokens. After a confirmed response, Daymark estimates the cost from reported usage. If it can price that usage safely, the same saved dispatch records the estimate and releases the excess once. An interrupted or unpriceable response keeps the full hold. **Configure** shows estimated spend separately from held allowance. Neither is an invoice or a provider refund. Provider prices can change: see [OpenAI model pricing](https://developers.openai.com/api/docs/models/gpt-5.6-terra), [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), and [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing).

Earlier reservations without verified usage stay held, including the existing uplift for earlier OpenAI holds that omitted cache-write pricing. A reset carries forward settled estimates separately before removing dispatch history. Unclassified holds still receive the conservative uplift. Reset and settings changes never create fresh credit.

<a id="how-daymark-runs-the-assistant"></a>
For authoring tools, saved operations and recovery guarantees, see the [lifecycle reference](read-extension-lifecycle.md#authoring-service).
