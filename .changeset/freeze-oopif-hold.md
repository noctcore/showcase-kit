---
"@noctcore/showcase-kit": patch
---

`freeze.network` now holds a cross-origin frame that the browser runs in a process of its own. Full Chromium (`browser: { channel: 'chromium' }`), Chrome, Edge and Electron isolate a cross-site frame that way. Before this fix, the kit never attached to such a frame, so its redirect hops and the requests of its workers could reach other hosts during a capture in url and cdp mode. Playwright's default headless shell runs the frame in the page's process and was already covered. The kit now attaches to each held page's out-of-process frames and holds them like the page, and the freeze tests run on both the headless shell and full Chromium, with a popup on full Chromium.
