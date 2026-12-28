# Package versions

Daymark’s Personal review candidate installs these independently packaged Keir builds:

| Package | Source revision | Checksums and file hashes |
| --- | --- | --- |
| `keir-runtime-node-0.6.0.tgz` | [Core `41472f5`](https://github.com/rore/keir-core/commit/41472f5554b4f9de43dba1e45c9d722b56f7c087) | [Runtime provenance](../vendor/keir-0.6.0-provenance.json) |
| `keir-authoring-0.1.3-intent.tgz` | [Authoring SDK `fa385e1`](https://github.com/rore/keir-core/commit/fa385e18356e7663ccf119f12823252157febe87) | [SDK provenance](../vendor/keir-authoring-0.1.3-intent-provenance.json) |

The SDK includes the compiler and instructions for the assistant. New Personal reviews use producer `keir-compiler-java/0.6.0` and preparation edition 6. Saved edition-4 reviews retain their original evidence. Existing task rules keep producer `keir-compiler-java/0.5.0` and edition 3.

The [tests](../tests/README.md) check archive and installed-file hashes, then use the packages to compile, check and run rules.

`vendor/` also holds older packages. A saved rule keeps running with the version it was approved on, and tests check that. Don't change or remove those files, their notices or their `*-provenance.json` records.
