# Package versions

Daymark installs these independently packaged Keir builds from `vendor/`. They are builds of Keir's `main` branch, not [releases](https://github.com/rore/keir-core/releases) yet.

| Installed package | Provenance and checksums |
| --- | --- |
| `keir-runtime-node-0.6.0.tgz` | [Runtime](../vendor/keir-runtime-provenance.json) |
| `keir-runtime-java-0.6.0.jar` | Used only by the tests of a Java host. `scripts/stage-ci-jvm-fixtures.sh` checks its digest. |
| `keir-authoring-0.2.0.tgz` | [SDK, compiler and assistant instructions](../vendor/keir-authoring-provenance.json) |

The assistant's instructions and the compiler come with the SDK package. Rules use [the formats that Keir specifies](https://github.com/rore/keir-core/blob/main/docs/specs/compiler-artifact.md#source-and-artifact-identity).

See [Run Daymark](running.md) for setup and the [test guide](../tests/README.md) to verify the installed packages.
