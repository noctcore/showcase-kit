---
"@noctcore/showcase-kit": patch
---

`freeze.network` now holds a cross-origin frame that the browser runs in a process of its own. Full Chromium (`browser: { channel: 'chromium' }`) isolates a cross-site frame that way, and Chrome, Edge and Electron are expected to (tested on full Chromium only). Before this fix, the kit never attached to such a frame, so its redirect hops and the requests of its workers could reach other hosts during a capture in url and cdp mode. Playwright's default headless shell runs the frame in the page's process and was already covered. The kit now attaches to each held page's out-of-process frames and holds them like the page, and the freeze tests run on both the headless shell and full Chromium, with a popup on full Chromium and a frame on a third site inside the cross-origin frame. An Electron `<webview>` guest page is a target of another type and stays a documented gap.

When the kit lets go of an attached app (cdp mode), each step (removing the routes, letting go of `freeze.network`, clearing the viewport override and emulated media, detaching) now gives up after 15 s with a warning that names it, so a stuck step cannot block the capture.

In url mode the kit now brings the page to the front before each screenshot. Once a page has opened a popup, full Chromium on Linux could stop drawing it (seen with the Chromium builds of Playwright 1.54 to 1.58), and the screenshot then timed out. With `browser.headless: false` this brings the window to the front on every shot, and a page that was hidden gets a `visibilitychange` before it is captured.
