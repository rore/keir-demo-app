# Package versions

Daymark installs these independently packaged Keir builds from `vendor/`. They are builds of Keir's `main` branch, not [releases](https://github.com/rore/keir-core/releases). They contain features that aren't released yet, such as Task views' read-only rules and settings.

| Installed package | Provenance and checksums |
| --- | --- |
| `keir-runtime-node-0.6.0-review-text.tgz` | [Runtime](../vendor/keir-0.6.0-review-text-provenance.json) |
| `keir-authoring-0.1.3-semantics-compatibility.tgz` | [SDK, compiler and assistant instructions](../vendor/keir-authoring-0.1.3-semantics-compatibility-provenance.json) |

The assistant's instructions and the compiler come with the SDK package. Task views use the `keir-dcm/6` model format if they rank tasks, and `keir-dcm/5` otherwise. In your own application, use [the formats that Keir recommends](https://github.com/rore/keir-core/blob/main/docs/specs/compiler-artifact.md#source-and-artifact-identity). Saved rules keep the versions they were approved with.

See [Run Daymark](running.md) for setup and the [test guide](../tests/README.md) to verify the installed packages.
