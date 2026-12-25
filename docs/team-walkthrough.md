# Walkthrough: several rules that work as one

A team lends out cameras. Maya wants every returned camera to be checked before its loan is closed. That takes more than one rule:

- when someone **adds** a loan, create a check for Sam
- when someone tries to **complete** the loan, stop them if the check isn't done
- **after** the loan is completed, create the next job

Maya describes all of this in one message. The assistant writes the rules together, and Maya tests, approves and turns them on together. Keir calls such a set a **mini-app**.

This page is for anyone who wants to see how that looks. You don't need to install anything. If you're new to Daymark, the [walkthrough with a single rule](customization-walkthrough.md) is a simpler start.

## 1. Describe the behavior

Maya is an admin of the Team project **Equipment loans**. Leo and Sam are members. Maya opens **Customizations**, picks the project and types:

> We lend out cameras. When someone adds a task tagged loan, create a linked task called Return check and assign it to Sam. Don’t let anyone complete the loan until the return check is done. Once the loan is completed, create a task called Clean and reshelve.

Maya doesn't say how many rules are needed or when each one runs. The assistant works that out from what Daymark allows.

## 2. Read the proposal

About a minute later, there is one proposal with three parts, one for each moment.

![One proposal with three parts: after a task is saved, before a task is completed, and after a task is completed.](images/team-walkthrough/01-proposal.png)

The text under **What it does** doesn't come from the assistant. Daymark reads the finished rules and describes them, so Maya sees what they really do.

Nothing is saved or running yet. To change something, Maya can send another message.

## 3. Check that the parts work together

Each rule could be fine by itself and the set could still fail. So the examples follow a loan from start to end.

Maya chooses **Confirm and check**. Daymark saves the draft and runs the rules on made-up tasks, step by step.

![Two examples, both matched. The first follows a loan through all four steps.](images/team-walkthrough/02-examples.png)

Example 1 is the whole story: the check is created, an early completion is stopped, Sam finishes the check, and the loan can then be completed. Example 2 shows that a task without the **loan** tag is left alone.

## 4. Approve and turn on

Maya chooses **Approve this draft**, and then **Turn on**. Each click covers all three rules. They can't be approved or turned on one by one.

From now on, the rules apply to every new task in the project, whoever adds it. No more AI requests are needed.

## 5. Use it

**Maya adds a loan.** The task **Lend camera to Studio North** is tagged **loan**. The first rule creates **Return check**, assigns it to Sam and links it to the loan.

![The loan, with Return check linked to it and assigned to Sam.](images/team-walkthrough/03-loan-added.png)

**Maya tries to complete the loan too early.** The second rule looks at the linked task. It's still open, so the loan stays open too.

![Daymark says that the task stayed open and shows the rule's message.](images/team-walkthrough/04-blocked.png)

**Sam completes Return check. Then Maya completes the loan.** This time it works, and the third rule creates **Clean and reshelve**.

![The loan and Return check are completed, and Clean and reshelve is open.](images/team-walkthrough/05-finished.png)

## What to remember

- **One request can need several rules.** Each rule runs at one moment.
- **The rules don't call each other.** The first one creates a linked task. The second one looks at that task. Daymark keeps the link.
- **They are one unit.** They are tested, approved and turned on together.
- **Each task keeps its rules.** If Maya changes the rules next week, loans that are already open keep the old ones.

## Try it yourself

1. [Run Daymark](../README.md#run-locally) and [turn on the assistant](../README.md#turn-on-the-ai-assistant). Your AI provider may charge you for messages.
2. As Maya, create a Team project and add Leo and Sam as members.
3. Open **Customizations**, pick your project and send Maya's message from step 1.

The assistant may word things differently or ask you a question first. Check the proposal and its examples, as Maya did.

## Look inside

- [How Daymark runs these three rules](read-extension-lifecycle.md#team-projects): what each rule contains, how they are linked, and what happens when something fails
- [Mini-apps in Keir](https://github.com/rore/keir-core/blob/main/docs/mini-apps.md): the general idea, and how to support it in your own application
- [Everything a rule can do](ai-authoring.md#what-a-new-rule-can-do) in Daymark

*This is a real session, with a real AI reply. Only the people and the tasks are made up. [Details](images/team-walkthrough/provenance.md).*
