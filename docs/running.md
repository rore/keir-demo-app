# Run Daymark and manage its data

The [README](../README.md#run-locally) has the quick start. This page covers separate copies, backups, reset and problems.

## What you need

| To | You need |
| --- | --- |
| Use tasks | Node.js 24.14.1 |
| Create rules with the assistant | Also Java 21 and a [provider key](ai-authoring.md#configure-a-provider). The provider may charge you |
| Run browser tests | Also the [test browser](../tests/README.md#browser-checks) |

There is no offline mode for creating rules in Daymark. To write and compile an extension without AI, use Keir's [getting started guide](https://github.com/rore/keir-core/blob/main/docs/quickstart.md).

## Run a separate copy

Choose a free port and a new data folder:

```sh
npm start -- --port 4317 --data-dir .data/try-daymark
```

Open the exact address it prints. Use the same `--data-dir` in every command for that copy.

## Your data

Tasks, saved rules and receipts are in `app.sqlite` inside `.data` or the folder you chose. If you saved provider settings in Daymark, `ai-authoring.json` in that folder holds the key separately. Keep both files private and out of Git.

A new database gets sample people, projects and tasks. Restarting keeps your changes and asks you to sign in again. Daymark refuses a database that it doesn't recognize. Keep that database with the app version that created it.

## Stop Daymark

Press Ctrl+C in its terminal and wait for it to finish.

<a id="stop-and-lock-recovery"></a>
### If it says the data is locked

While it runs, Daymark keeps a lock file, `app.lock`, in the data folder. After a crash, the file can stay behind.

1. Open the file and read the process number (PID).
2. Make sure that process was Daymark and has stopped. A missing PID alone isn't enough proof.
3. Delete only `app.lock`.

Never delete the lock of a running app, or the whole data folder. If you aren't sure, leave it and use another `--data-dir`.

<a id="reset-and-restoration"></a>
## Back up, reset and restore

**Reset** replaces your work with the sample data. It makes a backup first, and changes nothing if the backup fails. Stop Daymark, then run:

```sh
npm run reset -- --confirm
```

The backup goes to `backups/` in the data folder. Reset doesn't clear the record of AI spending, and it isn't a refund.

**Restore** a backup:

1. Stop Daymark and check that nothing is using its lock.
2. Copy the current `app.sqlite` somewhere safe.
3. Copy the backup over `app.sqlite`.
4. Start Daymark and check the projects and tasks of each person.

Never copy over the database while Daymark is running.

For a separate copy, add `--data-dir`, for example `npm run reset -- --confirm --data-dir .data/try-daymark`. To add the sample data without starting the app, use `npm run seed`. It never overwrites your changes.

<a id="keir-1-cutover"></a>
<a id="upgrade-an-earlier-database"></a>
### Upgrade

Daymark updates its database when a new version starts for the first time. Back up first, keep the old app with that backup, and practise on a copy.

If the upgrade refuses to start because events are still waiting, use the old app until they finish, then try again. After the upgrade, check in **Customizations** which rules are on.

To go back, open the backup with the old app in a separate folder. Anything saved after the backup isn't in it, so review that before you replace a newer database.

### Preview and apply tag changes on disposable data

In a Personal project's **Tasks**, open **Preview adding a tag**. Select the tasks, enter a tag and, optionally, a title filter. The preview shows the exact tag additions and tasks that already have the tag, don't match, or couldn't be checked. It leaves tasks unchanged.

The default launch leaves Apply once off. To exercise it, first build as shown in the [quick start](../README.md#run-locally), then start Daymark with a new disposable directory:

```sh
node src/server.mjs --port 3004 --data-dir ./disposable-tag-demo --task-impact-apply
```

After a complete preview, choose **Apply once**, then **Confirm tag changes**. To stop new changes, choose **Cancel remaining changes**. On restart, open **Preview adding a tag** to read the saved run. Use **Reconcile interrupted change** to check its original receipt. A reconciled absent receipt closes that target. **Resume remaining changes** starts only targets the run hasn't attempted. Changed tasks need a new preview.

For recovery, use this schema-28 build with the same directory and omit `--task-impact-apply`. It can reconcile receipts with dispatch disabled. Earlier builds reject schema 28. Preserve the current database and any journal; a pre-upgrade backup doesn't include later changes or receipts.

### Upgrade when a rule's meaning changed

Customizations rely on what Daymark's events and operations do. When a release changes one of those guarantees, `src/host-semantics.mjs` gets a new version and says which earlier versions still hold.

On start, Daymark lists each customization version that is still in use and is affected. This includes older versions that open tasks still use, even if the customization is off.

- **INCOMPATIBLE:** the release changed something this version relies on. Go back to the earlier release until the old behavior is kept, or prepare a new version and finish the older tasks first.
- **UNKNOWN:** nobody has decided yet. Review the customization, then declare the version compatible or incompatible.

The listed versions keep running. Daymark only stops them from being approved or turned on again.

<a id="http-and-dependencies"></a>
## Security

Daymark is a local demo. It accepts connections only from your own computer, and signing in is just picking a person. Don't put it on the internet or use it for real data.

Setup downloads packages from npm. Starting Daymark and using tasks contacts no one. The assistant sends [this information](ai-authoring.md#what-is-sent-to-the-provider) to your provider.

## Problems

| Problem | What to do |
| --- | --- |
| Rules can't be checked | Run `java -version` in the same terminal; it should be 21. Daymark looks at `KEIR_JAVA_BIN`, then `JAVA_HOME`, then `java`. To use another Java for Daymark only, set `KEIR_JAVA_BIN` to its full path |
| The port is in use | Choose another `--port` |
| The data is locked | See [above](#stop-and-lock-recovery) |
| AI settings are rejected | Use one of the [listed models](ai-authoring.md#configure-a-provider) and the full key. If the saved settings file is damaged, the assistant stays off |
| The provider refuses a request | Check the key, your account's access and its rate limits. Look at the saved status before sending again |
| The spending limit is used up | In Studio, open **Assistant settings** to review the limit and the costs so far. If you raise the limit or leave it blank, you may be charged more |
