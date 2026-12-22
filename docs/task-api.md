# Task API reference

Exact rules for Daymark's own task API. This API belongs to Daymark, not to Keir. [Inside the app](native-task-app-design.md) explains the design behind it.

<a id="local-protocol-and-dependency-boundary"></a>
## Requests

- Use the exact address that Daymark prints, including the port. The host is checked on every request.
- Sign-in, sign-out and every change also need the exact `Origin`, a JSON body within the size limit, and the session's context token.
- Only the built files in `dist/` are public.
- Responses aren't cached. Ordinary responses never set cookies.
- A missing resource and someone else's resource give the same "not found" answer.
- Source is UTF-8 text up to 64 KiB. Examples are sent as raw JSON strings: 1 to 8 of them, at most 64 KiB each and 128 KiB together. This lets the strict parser see duplicate keys. Preparation routes accept up to 1 MiB of JSON.

<a id="creation-attempts-and-readback"></a>
## Create a task

`POST /api/tasks` also needs an `X-Task-Create-Id` header containing a UUID. It identifies one attempt, so that a lost reply doesn't lead to a duplicate task.

Body: `{projectId,title,notes?,tags?,priority?,dueAt?}`. Code inside the app passes the UUID as `createTask(owner,input,{operationId})`.

| You send | You get |
| --- | --- |
| A new ID | A new attempt, even if the fields match an earlier one |
| The same ID and an equivalent body | The original result |
| The same ID and a different body | `409 CREATE_PAYLOAD_MISMATCH`. This doesn't mean the first attempt failed |

**Created:** `201` with the task. Repeating the request returns the task as it was then, even if it was edited or deleted later. It never creates the task again, so refresh the task list instead of adding this copy to it.

**Not created:** exactly this body:

```json
{"operationId":"<attempt UUID>","state":"NOT_CREATED","code":"RULE_DENIED","message":"Add a due date for this task."}
```

| Code | Status | Meaning |
| --- | --- | --- |
| `RULE_DENIED` | 422 | The rule blocked it |
| `CHECK_UNAVAILABLE` | 503 | The selected rule couldn't be checked |
| `STALE_ATTEMPT` | 409 | The attempt expired or was cancelled, or its rule changed |
| `NATIVE_REJECTED` | 422 | Daymark's own validation refused it |

Only this body, for the matching ID, confirms that nothing was created. A status code or a plain error doesn't. Input too malformed to process gets an ordinary validation error, and no result is saved.

### After a lost reply

`GET /api/task-create-operations/:operationId` never creates anything. It returns one of:

- `{operationId,state:"CREATED",task}`
- the saved `NOT_CREATED` body
- `{operationId,state:"UNRESOLVED"}`, which means the original request may still finish

What a client should do:

1. Keep the ID and the exact body you sent, separately from the editable form.
2. Read the result first.
3. If it's still unresolved, a person may choose to send the same ID and body again. Don't resend automatically, change the body, or use a new ID.
4. If it was not created, a corrected task is a new attempt with a new ID.

### What is guaranteed

- A created task, its event and its result are saved together. A `NOT_CREATED` result has no task or event.
- If two matching requests compete, a saved task wins over a later answer from a rule.
- Results don't change after a restart, or when the task is edited or deleted.
- Every read checks the session, the owner and access to the original project. Knowing the UUID isn't enough. Someone who lost access gets a general error, without the task or the rule's message.
- A full demo reset clears these records after backing them up. New sample projects get new IDs, so never point an old attempt at a new project.
- Drafts and attempt IDs in the browser may not survive a page reload.

Tasks created by a rule use their event's own key and receipts instead.

<a id="priority-and-due-time"></a>
## Priority and due time

| Field | Values | If omitted when creating | If omitted when editing |
| --- | --- | --- | --- |
| `priority` | `low`, `normal`, `high` | `normal` | Kept |
| `dueAt` | UTC time as `YYYY-MM-DDTHH:mm:ss.sssZ`, years 0001–9999, or `null` | No due time | Kept. `null` clears it |

You can change priority, due time or tags without sending the title and notes. To change the title or the notes, send both.

The app shows and accepts local time, labelled with the browser's time zone. It refuses a new time that is skipped or repeated when the clocks change. Editing other fields keeps the exact saved time.

<a id="tags-and-project-search"></a>
## Tags

A task has up to eight tags. Each is trimmed, normalized to NFC, lowercased and normalized to NFC again. It must then be 1–32 UTF-16 units, without commas, control characters or malformed Unicode. Duplicates count once.

Responses include `tags` as an array. Creating defaults to `[]`. When editing, omitting `tags` keeps them and `[]` clears them. A tags-only edit leaves the title and notes exactly as stored.

## Search

`GET /api/projects/:id/tasks/search` finds open and completed tasks in one project.

| Parameter | Meaning |
| --- | --- |
| `q` | Text in the title or notes, 1–120 UTF-16 units after trimming, without control characters or malformed Unicode |
| `tag` | One exact tag |
| `after` | Where the next page starts |

Send `q`, `tag` or both, each at most once. If you send both, both must match. Text search treats punctuation literally. It ignores case for ASCII letters only.

The response has `items` and `nextAfter`: up to 25 tasks, ordered by creation time and ID. Send `nextAfter` as `after`, with the same filters, for the next page. `null` means there were no more at that moment. An `after` value that doesn't exist or isn't yours gives "not found". Pages read current data, so refresh to see changes to earlier ones.

## Team members

`GET /api/projects/:id/members` lists members, for any current member. `POST` on the same address adds an existing user, for a current admin only.
