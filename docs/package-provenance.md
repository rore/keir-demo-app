# Package versions

Daymark installs these independently packaged Keir builds from `vendor/`. These are the builds pinned by this app, not new versions of the stable Keir releases.

| Installed package | Provenance and checksums |
| --- | --- |
| `keir-runtime-node-0.6.0-review-text.tgz` | [Runtime](../vendor/keir-0.6.0-review-text-provenance.json) |
| `keir-authoring-0.1.3-relationship-diagnostics.1.tgz` | [SDK, compiler and assistant instructions](../vendor/keir-authoring-0.1.3-relationship-diagnostics.1-provenance.json) |

Daymark loads the pinned instructions from the installed SDK. Ranked title views use edition 12 and producer `keir-compiler-java/0.8.0`. Other Task views can still use the configured edition 11 profile. Saved revisions retain their original preparation and configuration pins.

See [Run Daymark](running.md) for setup and the [test guide](../tests/README.md) to verify the installed packages.
