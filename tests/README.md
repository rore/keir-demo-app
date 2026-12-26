# Application verification

Build with `npm run build`. `npm test` uses Node's test runner and temporary SQLite databases. Full authored-source verification also needs the pinned compiler and Java 21. Tests do not install Java, change global configuration, reuse an operator database or make live provider requests.

Use [host integration](../docs/read-extension-lifecycle.md) for contracts and [package provenance](../docs/package-provenance.md) for exact staged dependencies and retained compatibility. Tests must keep prior approved bytes and receipts unchanged.

Before-create tests compile the three required rules with the actual compiler, run independent scenario expectations, approve and activate exact artifacts, and exercise native/API creation. They cover read consistency, the operation's own insert, parent budgets, cancellation, approval/selection changes, original-key concurrency, old/new artifact coexistence, native limits and unchanged automation receipt bytes. Separate decision-consumer checks reject malformed outputs, trace/ledger inconsistencies and handled rejections that return ALLOW.

Creation-operation tests exercise committed-response recovery across restart, canonical candidate mismatch, immutable snapshots after task edits/deletion, current project/session access, concurrent winners, atomic rollback, and the real exclusive reset/backup inventory. Browser checks cover the three actual rule journeys at desktop, 320px and 683×384, separately from mocked Studio presentation tests. They assert denial/unavailable field retention and a single corrected native save. Recorded browser qualification does not certify other browser engines or live deployment.

## What each layer proves

The v11 migration fixture, `fixtures/daymark-shipped-v11.sqlite.gz`, was created with Daymark `59c819a` and synthetic data. It includes all four completion states, a settled receipt and reconciliation, and legacy title and notes containing embedded NUL bytes. Tests also derive an exact v10 schema from it by removing the two v11 task columns. The v12 fixture, `fixtures/daymark-shipped-v12.sqlite.gz`, comes from upgrading that copy with exact Daymark `e007019` and settling its eligible pending event through the Keir 1 dispatcher. It also contains a definitive no-effect receipt from the old native adapter. Stage B tests retain both kinds of receipt and verify that a later unrevoked pending admission blocks cutover.

| Layer | Coverage and boundary |
| --- | --- |
| Native data/API/session tests | Owner-scoped CRUD, validation, committed-write identity, auth races, locks, fresh database initialization, rejection of unsupported databases before writable open, current backups, reset and restart preservation. |
| Distribution/compiler tests | Actual package/provenance identity, pinned compiler diagnostics, source/output bounds, cancellation and child-process settlement. A synthetic admitted artifact used in an API test does not qualify compiler semantics. |
| Task-effect simulation tests | Whole-suite validation before dispatch, exact artifact admission, synthetic capability calls and responses, independent expectations, match/nonmatch reports and confirmed/none/unknown effects. |
| Native effect storage/persistence/process tests | Original completion identity, atomic claim and effect receipt handling, recovery and bounded process-crash/restart guarantees against actual SQLite/native services. These are not arbitrary power-loss guarantees. |
| Runtime binding/dispatch tests | Complete compatible implementation binding, exact artifact preparation reuse, fresh invocation context, native denial/revocation/deadlines and unavailable binding without blocking native CRUD. |
| Authoring tests | Bounded project discovery and public contract, independent cases, durable turns/receipts/accounting, strict provider envelopes, cancellation and exact recovery. Scripted provider transports establish no live model compatibility. |
| Lifecycle tests | Exact item/revision/draft/evidence identity, approval independent of latest proof, separate activation, generation conflicts, deletion, and source/history preservation for current-contract revisions. |
| Browser UI tests | Human decisions and native navigation, current/proposed proof identity, outcome honesty, owner/late-response fences, layout, focus and retained unsent fields. Projection mocks are identified separately from full runtime journeys. |

Relevant files include `data.test.mjs`, `api.test.mjs`, `session-race.test.mjs`, `startup.test.mjs`, `distribution.test.mjs`, `compiler.test.mjs`, `task-effect-simulation.test.mjs`, `native-task-effect-storage.test.mjs`, `native-task-effect-persistence.test.mjs`, `native-task-effect-process.test.mjs`, `task-effects.test.mjs` and `task-effects-runtime.test.mjs`. The authoring and lifecycle suites cover current revisions, and the cutover tests exercise rejection of obsolete inputs.

`compiler.test.mjs` also covers the [batch launcher](../vendor/compiler-batch-provenance.json) that compiles the altered copies of a proposal in one process: the same bytes and rejections as the compiler CLI, incomplete output, its limits, Stop and the shared compiler slot.

`keir-scenario.test.mjs` checks the pinned historical Core assets and runs all 45 Keir 1 raw vectors through the shared lexical, structural and UTF-8 byte checks. `task-workflow-simulation.test.mjs` preserves scenario `/1`–`/3` reading and checks current `/4` admission. Fixture, typing, artifact admission and dispatch checks use the task-effect and task-workflow simulation suites. [Core input provenance](../vendor/keir-verification/provenance.json)

Provider configuration/setup tests use temporary synthetic credentials and settings. They cover local persistence, precedence, validation and fresh-conversation behavior without contacting providers. The allowance ledger preserves reservations across cancellation, reset and settings changes. Authoring boundary tests distinguish exact saved proof from latest evidence, exclude protected host authority, and retain exact current operation recovery after deletion. History pagination and continuity tests preserve older work without sending it automatically to a provider.

`studio-turns.test.mjs` covers Studio sends with a synthetic packet: exact replay, spending limits, Stop, late replies, lost access and a missing packet. `studio-confirm.test.mjs` interrupts Confirm after each durable write by restart, Stop, lost access and a failed final write. `mini-app-preparation.test.mjs` covers preparation against the staged Core packet when `KEIR_PREPARATION_PACKET` and `KEIR_PREPARATION_MANIFEST_DIGEST` are set, and skips those cases otherwise. `mini-app-examples.test.mjs` needs them too. It covers the check before a proposal is shown: complete examples, a refusal nobody showed, an untested condition, a wrong rule, and attempts to change an expected result.

`studio-restart.test.mjs` covers turning a rule off and on again, rechecking it, interrupted rechecks, fresh discussions after a stop, and the rules a Team member can read. `customization-first-use.spec.mjs` follows a new person through Personal and Team work at 1440 and 390 pixels. It needs the staged packet.

`host-semantics.test.mjs` tests every relationship Daymark declares against the real app, including what happens when the first write fails. It also covers version compatibility, versions that older tasks still use, and an operation nobody described. When you add or change a relationship in `src/host-semantics.mjs`, add or change its test here. The checks on the inventory host need Java and the staged packet.

`retained-work.test.mjs` opens 32 databases recorded from the last version with the earlier generator. It compares every saved discussion, review, source and receipt with the recorded reading, checks that new source and an earlier Confirm are refused, and checks that settled work never runs again. The databases do not contain every retained check format or an unconfirmed first-generation Team offer; the native settlement suites cover many, but not all, of the other formats. Do not regenerate these files from current code.

`task-rule-description.test.mjs`, `task-follow-up-summary.test.mjs` and `task-rule-projection.test.mjs` cover checked-artifact descriptions, old/current JSON/YAML compatibility, aliases, elapsed offsets, unsupported constructs and exact read-only lifecycle associations. `evidence-summary.test.mjs` separates verification, availability and effect certainty; `rule-description-view.test.mjs` checks human wording without interpreting executable source. `rule-changes.test.mjs` checks how two versions of a rule are compared.

## Browser checks

`studio-unsent-draft.spec.mjs` checks exact same-item draft retention across navigation and reload, person/item/authentication-session isolation, storage and fingerprint failures, first-item binding, and newer identical or empty edits across delayed acceptance, rejection and recovery. It uses synthetic saved items and scripted provider responses; retained drafts never become turns without an explicit send.

`shared-completion-studio.spec.mjs` runs Shared Studio with scripted assistant replies and the real compiler, checks and database: proposal, Confirm, approval, activation, native effect, replacement, history, Stop, and lost or late replies. It also reopens the assistant settings after setup and after a real spending refusal. Its packet-backed cases need the [staged Core packet](#full-browser-run). The other `studio-*` specs cover reading, reviewing and deciding on saved earlier work and do not contact an assistant.

From a checkout with the documented Node/npm runtime:

```sh
npm run build
npm run test:browser:install
npm run test:e2e
```

<a id="full-browser-run"></a>
Without more setup, that command **skips** some Studio cases. To include them, set these variables first:

| Cases | Variables |
| --- | --- |
| Studio with the pinned Core packet | `KEIR_PREPARATION_PACKET`: the folder from the [README setup](../README.md#turn-on-the-ai-assistant). `KEIR_PREPARATION_MANIFEST_DIGEST`: that packet's digest, computed as in [test.yml](../.github/workflows/test.yml) |
| A second host on the JVM | `KEIR_JVM_FIXTURE`: the root of a Core checkout. `KEIR_JVM_LOT_FIXTURE`: its `examples/java-host/lot-verification` directory. `KEIR_JVM_RUNTIME_JAR`: the packaged Java runtime 0.5.1 JAR |

Hosted CI sets the first group but not the JVM variables, so a passing CI run doesn't cover the JVM cases.

Browser setup downloads pinned Chromium into ignored `.tools/playwright/`, separate from installed browsers and profiles. Browser fixtures own their loopback ports, app processes and temporary databases. Screenshots and traces live under ignored `build/` output. Mobile viewports do not certify physical devices or other browser engines. Download/setup is separate from warm test execution.

`task-customization-ui.spec.mjs` uses exact mocked Studio, evidence and reaction projections alongside real isolated native CRUD. It covers inline review, secondary inspection of current and proposed proofs, mismatch inspection, separate approval and activation, and activation gating when the installation is unavailable. Reaction cases cover unavailable sources, UNKNOWN outcomes and independent reconciliation of an original UNKNOWN. Created-task links require an owner-scoped confirmed receipt. The suite also covers foreign and late-owner responses, lost completion response readback, return focus after inspecting a created task, and unsaved native fields on list refresh. The optional `TASK_UI_STATIC_ROOT` selects an already-built isolated UI fixture.

Layout, recovery, setup, lifecycle and integrated-authoring journeys cover owner boundaries, late responses, reading position, unsaved native fields and exact authority under the current contract. `continuous-authoring.spec.mjs` exercises current conversation and history pagination, retry at the exact cursor and lost first-create receipt recovery. Layout cases include wheel/PageDown, reachable header/composer, inspection-pane edges and splitter limits, and narrow/short viewports. Rendered designer review remains separate from automated assertions.

`studio-visual-polish.spec.mjs` checks the actual composition: distinct chat voices without a permanent behavior sidebar, full Summary initially closed, Proposed behavior/eligible Simulation access and a visible top Chat return. Cases include long names and unavailable descriptions, top/middle/latest reading anchors, resize with delayed earlier-message arrival, retained composer text, More round trips, late evidence after closing and visible-focus fallback. Simulation checks distinguish shown/recorded counts and expected unavailability from successful decisions; expanding a case shows independent Expected/Observed before deeper raw data. The React UI and isolated compiler/lifecycle evidence are real; the conversation is scripted. These focused checks do not qualify live models or the complete application.

`workspace-usability.spec.mjs` checks direct person choices, current-person input retention without reauthentication, task-only scrolling with stationary controls, navigation position, search/detail focus and visible project-tool actions at desktop, narrow and short sizes.

## Offline configured-AI fixture

`tests/fixtures/authoring-server.mjs` serves saved work and refuses assistant calls. `tests/fixtures/shared-studio-host.mjs` scripts assistant replies. Compiler, checks and application routes are real in both. Live-provider qualification is separate.

## Optional live checks and reporting

Keep default regression fast, record actual duration and investigate regressions. Use focused checks for changed behavior, then the required broader gates. Report failures, skipped work and mock boundaries explicitly; do not substitute a fixture PASS for actual package, provider or native execution verification. CI results and measured reports remain evidence with their stated scope, not production authentication or general durability guarantees.

## Candidate compatibility fixtures

[The retained 0.3.0 snapshot](fixtures/saved-core-0.3.0.json) contains fictional source, real compiled artifacts, simulated evidence, approvals and active selections captured from demo revision `74778142e29048bfae0493d264a2e6e2fe7a14fd`, using its unchanged independently packaged Core 0.3.0 compiler and runtime. It covers all three hooks. No provider was called. Tests restore the original byte pins and recreate its fictional referenced project; they do not stamp an old producer into a new artifact. The retained 0.3.1 snapshot was captured from demo revision `a484d92bdd91b2c0ac6e0f6232d33820a51ca360` with its unchanged 0.3.1 packages before this upgrade. The current guard-summary fixture was regenerated through the published 0.4.0 compiler; its 0.3.0 and 0.3.1 originals remain alongside it.

Candidate compatibility tests reopen old and new selections on their exact models, enforce producer/host matching, run both event hooks in both cache orders with real native receipts, and exercise concurrent guards through native ALLOW, DENY and unavailable-proof BLOCKED paths. Original identities, evidence, approvals and selections must remain unchanged. The authentic 0.4 snapshot was captured in disposable hosted [run 43459870891](https://github.com/rore/keir-demo-app/actions/runs/43459870891) from exact baseline `77feb10032d3b63475057564ca56099b1e498faa`, using its separately installed 0.4 compiler/runtime. Its inspected 143,497 bytes are pinned as SHA-256 `aff2c905a7de66e2c5b74738e474b0d14c922f2b059758d44ef3c3727cfaea94`. It contains three approved, selected hooks with their original source, artifacts and proofs. No old artifact is relabeled. The fallback baseline install and capture retain 120-second and 90-second child bounds inside the unchanged 25-minute job ceiling; their private cache and checkout are removed on exit. That run passed capture and build but failed nine Node regressions, so browser tests were skipped. It is not final journey acceptance.

## Conditional follow-up

`task-conditional-follow-up.test.mjs` compiles with the pinned candidate JAR and executes the installed runtime against six independently specified scenarios: eligible absent/found, Normal priority, another project, failed lookup and failed task read. Assertions include exact ordered calls, skipped lookup traces, complete outcomes and receipts, compiler rejection of unproved result access, conservative unsupported summaries, and real native creation/no-op behavior. `studio-conditional-follow-up.spec.mjs` adds the real app journey through scripted clarification, summary, simulation, separate approval/activation, native Tasks and reopening, with narrow/short summary checks. It makes no live provider requests.

`core-candidate-compatibility.test.mjs` reopens authentic saved 0.3.0, 0.3.1 and hosted-captured 0.4.0 approvals, retains their rows unchanged, and executes them beside new 0.5.0 rules in both cache orders across all three hooks. `distribution.test.mjs` checks installed package bytes and exact retained package identity. These checks do not establish atomic uniqueness for the open-task snapshot or general production scale. The [business example](../docs/customization-walkthrough.md#avoid-another-follow-up) describes the boundary.

## Numeric tag-count and notes journey

`task-tag-notes.test.mjs` specifies eight independent complete scenario expectations and native zero-through-eight tag boundaries, normalization/deduplication, whitespace-only notes, pre-hook rejection of invalid/nine tags, committed-response readback, later edits, automation immutable NONE receipts and replay, and retained/numeric profile switches. Summary negatives mutate actual checked protobuf overloads. Each test has a 60-second bound. Historical definition and fixture bytes stay unchanged.

`studio-tag-notes.spec.mjs` specifies the configured-offline saved-rule journey through real compile/simulation, saved-artifact summaries, separate approval/activation, collection/current/reload surfaces, and details/quick-button/Enter creation. It checks field retention, correction with a new operation ID, native readback, unchanged other-owner/hook selections, and no provider calls during native execution. Its 90-second bound and desktop/320px/683×384 checks do not qualify other browsers, live providers or deployment. [Hosted run 43474838743](https://github.com/rore/keir-demo-app/actions/runs/43474838743) passed at `331f2d910bc8c7117415f978035a017dfaec794f`: build, 606 Node passes with 12 existing opt-in process/crash skips, and all 261 browser tests. The complete tag/notes journey passed through all three native creation entries, reload and saved-artifact identity. Provider transport was scripted; no live-provider or deployment qualification is claimed.
