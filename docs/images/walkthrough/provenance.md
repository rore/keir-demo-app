# Walkthrough screenshot provenance

These are unedited screenshots captured on 24 December 2026 from the commit that added them. They are covered by the repository’s [Apache License 2.0](../../../LICENSE).

The flow follows the [walkthrough](../../customization-walkthrough.md) with fictional, disposable data. One assistant reply is scripted, using [shared-studio-host.mjs](../../../tests/fixtures/shared-studio-host.mjs) with the pinned Core authoring packet (manifest `2f4ab4631da2dba9afe90a6d71447c3afe1fda621ed7ff97ee07b8481286232f`). The packet, compiler, isolated checks, saved evidence, approval, activation and native task writes are real. The tagged task was added through Daymark’s API and completed in the app. No provider request was made. The capture verified that no task changed before activation and that running the rule made no AI request.

The rendered JavaScript SHA-256 is `d85d90dde4ec69d3d3401b9495a4d0e9ab68f4281f72936ed57fa38a57e81be0`; the stylesheet SHA-256 is `39a9dfceaaf03eb9d55397f0b4bd2a867a64c66cfc7e55fa7785590c051bd8dd`. Captured with Playwright and Chromium 156.0.8078.4 at a 1,440 × 1,000 CSS-pixel viewport. The images do not certify live assistant behavior, narrow layouts or other browser engines.

| Image | Bytes | SHA-256 |
| --- | ---: | --- |
| [01-proposal.png](01-proposal.png) | 63,682 | `657e5096e09de6cf2880e914cb83a2898e52adf198c5f0327f432c74405759c3` |
| [03-approved.png](03-approved.png) | 60,502 | `5ffd66e35e904a0607264a6b91617ea72908e19ae9089b4f6d33e50c00a30fe1` |
| [04-runtime.png](04-runtime.png) | 59,337 | `274f70049d7c09970fee67c2e1476e6596b69f79101f94586a13d72ade3ac9d1` |
