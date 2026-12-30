# Package versions

The local Daymark Task view and shared Studio candidate installs these independently packaged Keir builds:

| Installed package | Provenance and checksums |
| --- | --- |
| `keir-runtime-node-0.6.0-configured.tgz` | [Runtime](../vendor/keir-0.6.0-configured-provenance.json) |
| `keir-authoring-0.1.3-renewal-repair.tgz` | [Shared authoring SDK, compiler and assistant instructions](../vendor/keir-authoring-0.1.3-renewal-repair-provenance.json) |
| `keir-authoring-0.1.3-correction-explanation.tgz` | [Shared authoring SDK with correction explanations](../vendor/keir-authoring-0.1.3-correction-explanation-provenance.json) |

Daymark loads the verified instructions from the installed SDK. New proposals use the shared edition-9 preparation packet, including for Task views with editable settings, with producer `keir-compiler-java/0.7.0`. Saved revisions retain their original preparation and configuration pins.

See [Run Daymark](running.md) for setup and the [test guide](../tests/README.md) to verify the installed packages.
