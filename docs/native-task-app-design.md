# Notes for changing Daymark

This page is only for people who change Daymark's code. The task app is just a stage for Keir. To see how an application uses Keir, read [How Daymark uses Keir](read-extension-lifecycle.md).

Daymark is one local process: React screens, a Fastify API and SQLite. The [source map](../src/README.md) shows where everything is. The code and [tests](../tests/README.md) define the exact behavior.

<a id="session-and-request-context"></a>
## Keep people's data apart

- The owner comes from the session, never from the request.
- Each request carries a token for the screen that sent it. The token and the cookie must belong to the same live session.
- Check the session again right before each database operation, with no pause before the transaction.
- Switching person creates a new session. Late replies for the old one are ignored.
- Changes need the exact host, port and `Origin`.
- Someone else's data and missing data give the same "not found" answer.

<a id="data-model-and-storage"></a>
## Keep saved data safe

- Put changes with several steps in one transaction. A failed operation changes nothing.
- A restart never overwrites edits. A reset makes a verified backup first.
- Start and reset use the same lock, and never take it from another process.
- Upgrades keep existing IDs, text, rules and receipts. An older app refuses a newer database.

<a id="creation-attempts-and-readback"></a>
## Never create a task twice

- Every attempt to create a task has its own ID. Sending the same ID again returns the first result.
- After a lost reply, read the result first. Retry only with the same ID and content, and only when a person asks.
- Until the result is known, don't change the content or use a new ID.
- A task, its event and its result are saved together.

## Deleted projects

Deleting a project hides it and its tasks everywhere, and its rules stop running. The rows stay in the database, because receipts, rule history and AI spending refer to them. A saved Personal rule that names a deleted project still opens, but has no effect there. Everyone keeps at least one Personal project.

<a id="team-projects"></a>
## Team projects

- Check current membership on every request, including repeated ones.
- Save which rule version applies to a task in the same transaction that creates the task.
- Run the completion check outside the transaction. Then check the session, membership, assignment, rule version, deadline, revocation and the facts it read again, inside the transaction that saves.
- Create a follow-up at most once. Save it together with its link and receipt.
- Only an admin can delete a Team project, and not while the assistant is working in it.

To try this without AI, use the test fixture. It needs Java 21 and a **new** folder. `.data` must already exist; it's created the first time you start Daymark:

```sh
npm run build
node scripts/team-native-fixture.mjs .data/team-fixture
node src/server.mjs --data-dir .data/team-fixture --port 3179
```

Sign in as Maya, open **Shared collection** and add a task. She can't complete it until Leo completes the linked review.

<a id="local-protocol-and-dependency-boundary"></a>
## Studio

- Studio shows the conversation and the rule side by side. A proposal, the live version and a saved draft are separate views of the rule. Never mix their content or their status.
- Show what no example tests next to **Confirm and check**.
- Confirm, approve and turn on are separate decisions, each for an exact version.
- If the reply to a decision is lost, read the saved state back before you offer the decision again. Reading it back never repeats the decision.
- Older discussions and proposals are read only.

## Dependencies

- Node 24.14.1 is the tested version. Its SQLite API is experimental.
- The `glob` override replaces a vulnerable version. Remove it only when the static-file plugin ships a fixed version that has been checked.
