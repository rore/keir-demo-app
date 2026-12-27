# Working in keir-demo-app

At start, resume, context recovery, handoff or new assignment, load `persistent-agent-roles`, verify your Relay name and reread the mapping, mapped guide and shared guidance once for that event. If unavailable, report the gap and continue independently authorized work.

Use `roles/mapping.yaml` and the guides in `roles/` in the primary Core checkout for both repos. Do not substitute a task worktree, handoff or GitHub copy. Roles do not assign work or change session settings.

- Keep tracked content and commit identity free of private paths, identities and operational details. Use relative references or generic examples. Follow the public-content rule in Core's `roles/shared.md`.
- Keep the app useful without Keir or AI. Domain services own persistence, native validation, authorization and transaction boundaries.
- The manager maintains the roadmap in `keir-core/roadmap/`. Keep implementation and tests here. For code, mixed or governance changes follow Core's `docs/internal/workflow/current-process.md` with one Core Work Record and explicit task identity. Resolve and check it from Core and record demo revision and test evidence. Documentation-only changes under `docs/`, `README.md` and `CONTRIBUTING.md` are exempt. Do not install a second workflow or copy records here. Work on `main` within existing authorization. PRs are optional. Keep risk-based reviews and verification.
- Consume independently packaged `keir-core` components. Do not copy the compiler or runtime into this repository or depend on a sibling checkout for normal builds.
- Host-bind identity, tenant, protected origin and replay keys. A search-before-create check does not establish atomic uniqueness.
- Use the exact compiled artifact and Node runner in simulation and production. AI cannot certify contracts or approve activation.
- Test real adapter guarantees separately from simulated outcomes. Do not claim a scaffold or fake adapter proves production behavior.
- Protect the user's environment: isolate tools and test data. Obtain explicit approval before changing installed tools, global configuration, PATH, persistent environment variables, integrations or user services. Ordinary repository edits and isolated tests are authorized by the task.

- Write for one reader and task. Human guides lead with purpose and an example; agent guides give inputs, actions and constraints. Consolidate before adding pages, link canonical contracts, and keep release/qualification logs out of usage instructions. Follow Core's `roles/documentation.md`.
