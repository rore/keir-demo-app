# Package versions

Daymark installs two released Keir packages:

| Package | Release | Checksum and file hashes |
| --- | --- | --- |
| `keir-runtime-node-0.5.2.tgz` | [Core 0.5.2](https://github.com/rore/keir-core/releases/tag/v0.5.2) | [keir-0.5.2-provenance.json](../vendor/keir-0.5.2-provenance.json) |
| `keir-authoring-0.1.1.tgz` | [Authoring SDK 0.1.1](https://github.com/rore/keir-core/releases/tag/authoring-sdk-v0.1.1) | [keir-authoring-0.1.1-provenance.json](../vendor/keir-authoring-0.1.1-provenance.json) |

The SDK includes the compiler, `keir-compiler-java/0.5.0`, and the instructions for the assistant.

Both files are the released ones, unchanged. The [tests](../tests/README.md) check their hashes, then use them to compile, simulate and run rules.

`vendor/` also holds older packages. A saved rule keeps running with the version it was approved on, and tests check that. Don't change or remove those files, their notices or their `*-provenance.json` records.
