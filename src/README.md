# Application source

`data.mjs` owns native task services, SQLite constraints and data lifecycle. `app.mjs` exposes the same owner-scoped operations behind Fastify session/Origin checks. `server.mjs` owns loopback startup and the shared exclusive data lock. `web/` contains the React/TypeScript native workspace; Vite builds it into `dist/`.

The Personal customization path uses the independently packaged Node runtime and Java compiler:

| Responsibility | Implementation |
| --- | --- |
| Host model, hook catalog and exact package pins | [extension-catalog.mjs](extension-catalog.mjs), [numeric DCM](../extensions/task-effect/numeric/dcm.json), [retained authoring DCM](../extensions/task-effect/retained/dcm.json) |
| Before-save decision and native continuation | [task-create-guard.mjs](task-create-guard.mjs), [app.mjs](app.mjs) |
| After-save binding, dispatch and native effects | [task-effects.mjs](task-effects.mjs), [data.mjs](data.mjs) |
| Exact-artifact simulation and decision consumption | [task-effect-simulation.mjs](task-effect-simulation.mjs) |
| Source compilation | [compiler.mjs](compiler.mjs) |
| Pinned Core packet, published operations and preparation | [preparation-packet.mjs](preparation-packet.mjs), [feasibility-catalog.mjs](feasibility-catalog.mjs), [mini-app-authoring.mjs](mini-app-authoring.mjs), [mini-app-preparation.mjs](mini-app-preparation.mjs) |
| What Daymark's events and operations mean, its version, and the saved versions a change affects | [host-semantics.mjs](host-semantics.mjs) |
| What an example may do, and how it runs against isolated tasks | [mini-app-native-check.mjs](mini-app-native-check.mjs) |
| Runs a proposal and its altered copies for [Core's verifier](https://github.com/rore/keir-core/blob/main/docs/specs/host-semantics.md#check-what-the-examples-show) | [mini-app-examples.mjs](mini-app-examples.mjs) |
| Turns, Confirm, accounting and provider transport | [authoring-service.mjs](authoring-service.mjs), [team-authoring-turns.mjs](team-authoring-turns.mjs), [shared-completion-authoring.mjs](shared-completion-authoring.mjs), [authoring-provider.mjs](authoring-provider.mjs) |
| Saved revisions, evidence, approval and selection | [extension-lifecycle.mjs](extension-lifecycle.mjs) |
| Host UI and the customization list | [web/main.tsx](web/main.tsx), [web/Customizations.tsx](web/Customizations.tsx) |
| Studio for new Personal and Team work | [web/SharedCompletionStudio.tsx](web/SharedCompletionStudio.tsx) |
| Assistant settings, and the editor for earlier Personal work | [web/Studio.tsx](web/Studio.tsx) |
| Earlier Team work, Team history and Team controls | [web/TeamCapability.tsx](web/TeamCapability.tsx) |

Adapters call native services with trusted host-bound identity. AI proposes source and scenarios; Daymark validates tools and authorizes real operations. People approve and turn on rules through Daymark. The proposed [reusable Studio boundary](../docs/studio-embedding.md) is not a separately packaged component.

Team projects add their own saved revisions, admission and native effects in [team-capability.mjs](team-capability.mjs), [team-native.mjs](team-native.mjs) and [team-runtime.mjs](team-runtime.mjs). [shared-completion.mjs](shared-completion.mjs) runs the completion rules that both scopes share.

Personal and Team use the same [turn logic](keir-authoring-agent.mjs) and the same pinned Core instructions and preparation tool. The app has no authoring instructions of its own. Work saved by earlier versions is read through its original formats and cannot start new authoring.
