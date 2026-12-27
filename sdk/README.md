# Embed the authoring pilot

Use `@keir/authoring` to prepare and check a proposed rule, then let a person approve it and turn it on. For example, a host can ask two questions before saving a request: may it proceed, and may it skip manual review?

```js
import { createAuthoring, sqliteStore } from '@keir/authoring';

const studio = createAuthoring({ host, provider, store: sqliteStore(db) });
const state = await studio.read(session);
const next = await studio.command(session, {
  action: 'send', version: state.version, operationId: crypto.randomUUID(), text
});
```

Supply a dedicated `node:sqlite` database per policy scope. This pilot keeps a snapshot per checkpoint, including earlier receipts and examples. It suits a small trusted group of administrators who share the conversation and one active rule set. Daymark uses the same turn, preparation, verification and React modules with its own scoped transactions and selection rules.

- The server sets `actor` and `sessionId` and supplies `authorize()` which throws if access has changed. Pass an `AbortSignal` as `signal` to stop work. Bind mutations to the authenticated origin. Never accept host declarations or evidence from the browser.
- `host` publishes a static catalog, host semantics and isolated operations. It resolves trusted model bytes and runs `observeCase` with synthetic inputs and compiled artifacts. Return observed rows and ordered invocations. Include order in expected facts when it matters. `validateTrace` can check the two agree.
- The provider returns text or one tool call. Reserve the maximum cost per call. This pilot retains reservations even on uncertain dispatch. A custom store must check the prior version and operation binding, call the supplied authorization check before writing, and commit each snapshot atomically. See [the interfaces](index.d.ts).
- Render `Studio` from `@keir/authoring/studio` with `state`, `pending` and an `act(action, text)` callback that sends the current version and a fresh operation ID. After an interrupted command, read the saved state. Replay the same ID and input to read back without repeating work. `confirm` saves and checks. Use `check` to finish an interrupted check. A fresh check clears draft approval. `approve`, `activate` and `disable` are separate human commands.
- Before a protected action, call `studio.selected()`. Only an explicitly disabled policy returns null and permits the native path. Initialize a new scope with `disable` or activate a checked draft before accepting requests. Otherwise use the returned manifest and artifacts with the pinned runtime. Stop on errors. Keep permission checks and writes in the host.

## Pack locally

Use Daymark's Node and Java prerequisites. Run `npm ci` at the repository root. Stage the [pinned Core checkout](../README.md#turn-on-the-ai-assistant) and set `KEIR_PREPARATION_PACKET` to its absolute path. No provider key is needed for packing.

```sh
mkdir -p build
cd sdk
npm pack --pack-destination ../build
```

Install the resulting archive and `vendor/keir-runtime-node-0.5.1.tgz` in the consuming app. React is optional for server-only use. The archive includes the verified Core packet, compiler distribution and notices. Only preparation needs Java. The package is private and its API is experimental.
