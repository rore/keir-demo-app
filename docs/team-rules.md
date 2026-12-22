# Rules in a Team project

In a Team project, a rule applies to everyone's tasks in that project. Only project admins can create, approve or turn on rules.

## Create a Team project

1. Choose **New project** next to the project list, then **Team**. You become its first admin.
2. To add people, open **Project settings → Manage members**. You can add existing demo users.

Members can see who else is in the project with **View members**. A new project starts without rules.

<a id="author-a-team-customization"></a>
## Create a rule

1. In **Customizations**, select the Team project.
2. Choose **New customization**. If the project already has a draft, discussion or rule, choose **Open Studio**.
3. Describe what you want. The steps are the same as for a [Personal rule](ai-authoring.md#create-or-change-a-rule): review, **Confirm and check**, **Approve this draft**, **Turn on**.

If the assistant isn't set up, choose **Configure**. It uses the [same settings](ai-authoring.md#configure-a-provider) as Personal rules.

The examples use made-up people and tasks. Real tasks and the rule in use don't change. Open **See how it works** under **Examples** to follow one. If an example fails, Studio shows what it expected and what happened.

You can't approve a rule if its check is missing, out of date or not sufficient. A newer check needs a new approval, even if it passes.

## Which tasks a rule affects

Each new task keeps the rule that was on when it was created, or "no rule" if there was none. Turning on another rule affects only tasks created after that.

When a rule blocks completion, the task shows the reason. The reason belongs to the last attempt, so it may no longer apply. Open the original task to see the follow-up linked to it.

If Daymark isn't sure whether a follow-up was created, choose **Check again**. This reads the saved result. It doesn't run the rule again.

<a id="saved-team-history-and-controls"></a>
## See the rule in use and older versions

- **What's in use**, in Customizations, shows the current rule, even if Studio has a different draft.
- **More**, in Studio, has the other saved versions.
- **Open earlier Team work** appears when there are older drafts or discussions. You can read them, and use **Check examples** on an existing draft, but you can't save new source there.

<a id="check-stop-or-revoke-a-team-rule"></a>
## Turn a rule off

Choose **Turn off** on its card, then **Confirm turn off**. If the card shows a different version, use **More → Turn off**.

New tasks start without a rule. Existing tasks keep the rule they started with.

## Revoke a rule in an emergency

Revoking blocks one version permanently, including for tasks that already use it.

> **This can't be undone.** Unfinished tasks that use this version can no longer be completed. There is no repair or restore.

1. Open an affected task. Below its fields, open **Rule version for this task** and note the reference.
2. In Studio, open **More → Advanced: emergency revocation**.
3. Under **Version to revoke**, find the same reference. Use **More versions** if you need to.
4. Choose **Review emergency revocation**. Check the reference and the consequences. The counts are a guide: completed tasks may still have unfinished rule actions.
5. Choose **Permanently revoke this version**.

If that version is in use, it's also turned off. Completed tasks, follow-ups and receipts stay, and linked follow-ups can still be completed. To replace the rule, describe the new behavior in the conversation and go through the steps again.

## If you don't get a reply

| What you were doing | Choose |
| --- | --- |
| Sending a message | **Check saved work** |
| **Confirm and check**, approving or turning on | **Read saved state** |
| Turning off or revoking | **Check saved action** |
| Approving or turning on in the earlier editor | **Check saved action** |

These only read what was saved. Do this before trying again, and don't change what you were acting on in the meantime. Seeing the current state alone doesn't tell you how an unconfirmed action ended.
