# Walkthrough screenshot provenance

These are unedited screenshots captured on 22 December 2026 from the commit that added them. They are covered by the repository’s [Apache License 2.0](../../../LICENSE).

The flow follows the [walkthrough](../../customization-walkthrough.md) with fictional, disposable data. One assistant reply is scripted, using the test packet in [scoped-studio.mjs](../../../tests/fixtures/scoped-studio.mjs). The compiler, isolated checks, saved evidence, approval, activation and native task writes are real. No provider request was made. The capture verified that no task changed before activation and that running the rule made no AI request.

The rendered JavaScript SHA-256 is `0de08b45c89860750b0e4f4cfda191d3ffbdd154c7ed33e04052ee6777d14da5`; the stylesheet SHA-256 is `77bf455508d6886b923718a96efeff1850591a8e7174060f593b3e1ac392fdf5`. Captured with Playwright and Chrome 159.0.8154.112 at a 1,440 × 1,000 CSS-pixel viewport. The images do not certify live assistant behavior, narrow layouts or other browser engines.

| Image | Bytes | SHA-256 |
| --- | ---: | --- |
| [01-proposal.png](01-proposal.png) | 82,086 | `ebb35ef773038474f190f6cd9c4c6ffed10eadcfe241d5faf61cdbd0d0afcbaf` |
| [02-checked.png](02-checked.png) | 63,615 | `68cfdecf17f1ec29ab742afb230ec643a1b0a25c639a58086fed485c5ebeae4e` |
| [03-approved.png](03-approved.png) | 77,542 | `6fb6b1914a14b5fee80885caa2841c28b6a273534a0aee1a7edea03c69cddb08` |
| [04-runtime.png](04-runtime.png) | 73,444 | `a5cbfb4146d4fdb03e21391a8be18adaadfb66ce276d97eaf2995ae316d4f2b5` |
| [05-saved-task.png](05-saved-task.png) | 74,855 | `3b8ca99d33de9172392801970e14fce2b2a87cea136dd643f80f4739a6e51a13` |
