# Task-domain integration assets

Daymark's model for task rules is in [extensions/task-effect/](../extensions/task-effect/), and the one for Task views is in [extensions/personal-review/](../extensions/personal-review/). Preserve their exact bytes and pins. [extension-catalog.mjs](../src/extension-catalog.mjs) decides which model, compiler and package go together.

Each person's source, compiled rules, reviewed examples and results live in the local database. See [how Daymark uses Keir](../docs/read-extension-lifecycle.md) and the [source map](../src/README.md) for the adapters.

Capabilities wrap native task services. Domain types and host-bound fields must stay consistent with those adapters. Approval, activation and current native permission are separate requirements. Framework schemas and artifact rules belong to [Keir Core](https://github.com/rore/keir-core), not this directory.
