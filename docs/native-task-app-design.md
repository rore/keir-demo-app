# Inside the Daymark app

This page is for people who change Daymark or want to see how a host backs up what Keir promises. It covers the app around Keir: sessions, data, permissions and Team projects. [How Daymark uses Keir](read-extension-lifecycle.md) covers the rules themselves.

<a id="small-application-boundary"></a>
## The pieces

| Piece | Built with |
| --- | --- |
| Screens | React, TypeScript and Vite |
| API and static files | Fastify, same origin |
| Data | SQLite, through Node's built-in `node:sqlite` |
| Rules | Keir's compiler and Node.js runtime |

It is one local process, reachable only from the same computer. Starting it and managing tasks needs no AI, Java, copy of the Keir repository or browser download. There is no ORM, server rendering or cloud database.

Node 24.14.1 is the tested version. Its SQLite API is experimental, so don't describe it as stable. Keep exact package versions in the lockfile.

The [source map](../src/README.md) shows where everything is.

### The assistant

The [turn logic](../src/keir-authoring-agent.mjs) doesn't depend on tasks, and an [offline test](../tests/authoring-agent.test.mjs) runs it with a different host. It's code inside this app, not a packaged SDK.

- Its instructions and its `prepare_candidate` tool come from the [pinned Keir files](../README.md#turn-on-the-ai-assistant). If those are missing or different, **Send** is off and saved work stays readable.
- Daymark supplies the [published operations](../src/feasibility-catalog.mjs), the [compilation and validation](../src/mini-app-preparation.mjs) and the [signed-in turns](../src/team-authoring-turns.mjs).
- Only people approve drafts and turn them on.

<a id="session-and-request-context"></a>
## Sessions

Maya, Leo and Sam are fictional, and signing in is just choosing one. This is not production authentication. Still, one person's data must never reach another, even with several tabs open or slow replies.

- **Two values identify a request.** An HttpOnly, SameSite cookie holds the session. A separate token ties each request to the screen that sent it. Both must belong to the same live session, or nothing is read or written.
- **The owner never comes from the request.** It comes from the session.
- **Switching person makes a new session** and ends the old one. The browser clears its data, drafts and errors, cancels old requests and ignores late replies.
- **The session is checked again right before each database operation**, with no pause between that check and the transaction.
- **Only sign-in and sign-out change the cookie**, one at a time.
- **A tab with an old session goes back to sign-in.** It never takes on the new person.
- Changes need the exact host, port and `Origin`. Cookie settings alone aren't enough protection.
- Text from users is always shown as text.

Sessions are kept in memory, so a restart asks people to sign in again. Work that was saved before signing out stays saved. The browser must support Web Locks and BroadcastChannel; the pinned Playwright Chromium is the tested one.

<a id="data-model-and-storage"></a>
## Data

| | Fields |
| --- | --- |
| **Project** | ID, owner, name (1–80 characters), created and updated times |
| **Task** | ID, project, title (1–120), notes (0–4000), priority, due time, up to eight tags, `open` or `completed`, created and updated times, and a completion time only when completed |

The owner of a task comes from its project and never changes. Completing a task twice is harmless. Tasks can't be reopened or deleted.

When you change this code, keep these rules:

- Use parameterized queries, and enable and verify foreign keys on every connection.
- Put sample data and multi-step changes in one transaction. A failed operation leaves the data as it was.
- Add sample data only to a new database or on an explicit reset. A restart never overwrites edits.
- Start and reset take the same lock. A second process stops safely and never takes over a lock.
- Reset needs confirmation and a verified backup. If the backup fails, nothing changes.

The [task API reference](task-api.md) has the exact field and request rules.

### Database versions

Upgrades run in one transaction, after checking the format, integrity and foreign keys. They keep existing IDs, text and rule records.

| Schema | Adds |
| --- | --- |
| 9 | Tags, empty for existing tasks |
| 11 | Priority (`normal`) and due time (none) for existing tasks |
| 15 | Team projects, membership, creator and assignee, and the link to the original task. Existing projects stay Personal |

An older app refuses a newer database. Back up and test the restore before upgrading. Restoring a backup also removes anything saved after it. Reset works only on the current schema.

<a id="team-projects"></a>
## Team projects

[Rules in a Team project](team-rules.md) explains how to use them. This is how they work inside.

**Who can do what**

| Action | Who |
| --- | --- |
| Read, search and create tasks, and see members | Any current member |
| Edit or complete an assigned task | The assignee or an admin |
| Edit or complete an unassigned task | Its creator or an admin |
| Add members, and manage rules | Admins |

Membership is checked on every request, including repeated and recovery requests. `owner_id` is the key the project is stored under, not the person acting. Personal code can't read or write Team data.

**How a rule stays with a task**

- When a task is created, Daymark saves which rule version applies, or that there is none, in the same transaction. Later changes affect only new tasks.
- If a rule needs a hook that isn't there, completion is blocked. A hook that's deliberately unused is saved as unused.
- The completion check runs outside the database transaction. Daymark then checks the session, membership, assignment, rule version, deadline, revocation and the facts it read again, inside the transaction that saves the completion.
- Revoking blocks a version for good, for future actions and for completing the unfinished tasks that use it.

**How follow-ups are created**

- After a task is saved or completed, a rule can update that task or create one follow-up. It can link the follow-up to the original and choose its title and assignee. [What a rule can do](ai-authoring.md#what-a-new-rule-can-do) has the full list.
- A creation runs at most once. The new task, its link and its receipt are saved together.
- A task created by a rule never triggers another creation rule.
- Recovery reads the receipt and doesn't run Keir. The rule's own result and what Daymark observed are kept apart.
- If it isn't certain whether a follow-up was created, the original task stays unresolved. If it's certain that none was created and the rule requires one, the task stays blocked. There is no repair or retry.

### Try the internals without AI

This separate fixture installs two compiled rule versions directly: one creates a linked review task, the other blocks completion until the review is done. It isn't the Studio flow. In a separate checkout with Node 24.14.1 and Java 21:

```sh
npm run build
node scripts/team-native-fixture.mjs .data
node src/server.mjs --data-dir .data --port 3179
```

The directory must be new; the fixture refuses an existing one. Never use it with data you want to keep.

1. Sign in as Maya, open **Shared collection** and add a task. Its details link to a review task.
2. Try to complete the original. It's blocked.
3. Switch to Leo and complete the review.
4. Switch back to Maya and complete the original.

## Screens

- Desktop shows projects and tasks side by side. A narrow screen uses a project selector and full-width views, not a squeezed sidebar.
- The style is light surfaces, dark ink, blue-black actions, rust for errors, fine borders and one sans-serif font. No gradients, decorative numbers or unused navigation.
- The logo reads Daymark, with "A KEIR Demo" directly below it.
- Every form has labels, visible keyboard focus and errors next to the field. Closing a panel returns focus to where it was.
- Before calling a screen finished, look at it on desktop and mobile in each state: normal, empty, loading, field error, API failure and expired session.

[Studio design](extension-studio-design.md) covers the customization screens.

<a id="required-checks"></a>
## What the tests must cover

- **Data:** every operation against a real temporary SQLite database: limits, missing and foreign IDs, forged owners, rollback, repeated seeding and restart, for all three people.
- **Sessions:** old cookies, one person's token with another's cookie, late replies, switching while requests are open, and out-of-date tabs. Check that no data changes.
- **Reset:** competing start and reset, a running server, and a failed backup, restore or reset.
- **Browser:** sign-in, projects and tasks, switching, slow replies, restart, keyboard use, and empty and error screens on desktop and mobile.

Each test uses its own process, port and database, and never touches an app that is already running. Keep browser and slow or live tests separate from the default run, and measure how long the default run takes. Also check a clean install, build and start. The [test guide](../tests/README.md) has the commands.

## Dependencies

- Setup downloads packages from npm. Starting the app and managing tasks contacts no one. The assistant sends [this context](ai-authoring.md#what-is-sent-to-the-provider) to your provider.
- The `glob` override replaces a vulnerable version used by the static-file plugin with the tested `14.0.3`. Remove it only when the plugin ships a fixed range that has been checked. Don't force-upgrade everything.
- `npm run test:browser:install` downloads the pinned Chromium into `.tools/playwright/`. It doesn't install Linux system libraries. Only the browser tests need them.

The 100 ms reserve [described here](read-extension-lifecycle.md#running-a-rule-safely) was set after measuring 40 saves to disk, the slowest taking 26.17 ms with two reads. It isn't a worst case for four reads.
