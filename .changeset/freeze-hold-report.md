---
"@noctcore/showcase-kit": patch
---

`freeze.network` now fails the capture, naming the target's URL, when it could not hold a page, popup, frame or shared worker, instead of letting it run unheld without a word.

Behaviour change: when holding a target fails (for example its `Fetch.enable` gets no reply within 10 s), the kit still lets the target run so the app does not hang, warns at once with the target's kind and URL, takes no shot from then on and removes an image taken while it happened, so the capture fails. After the last shot of each language the kit waits for every hold still in flight, so a hold that fails near the end also fails the capture and removes that language's images. Before, a failure to hold a frame, popup or shared worker was silent and the target ran with the network open. A target that was already gone before it ran (the browser had no target with that id when the kit asked, before resuming it) is not reported; a target that ran and then went away is reported, and any other answer counts as running. A failure to hold the page itself now reads `freeze.network could not hold page ...`.

The warning for a cdp teardown step that runs past 15 s now also says that the app may stay held for a few more seconds while that step finishes.

In cdp mode with `freeze`, setting up the freeze routes and scripts on the attached page is now bounded by `timeouts.readyMs`. Playwright's `page.route` takes no timeout, and on full Chromium it was seen to wait for good for a reply on a page attached over CDP (about once in 500 CI runs), which hung the capture with no message. The capture now fails with `setting up the freeze routes and scripts did not finish within ...ms on the attached app.`; running it again works. The kit no longer turns off frame auto-attach on each held session before it lets go, a defensive step that was unrelated to that hang.

> [!WARNING]
> A `freeze.network` capture that passed before can now fail: when a page, popup, frame or shared worker could not be held, the capture fails instead of keeping images taken with the network open. In cdp mode with `freeze`, a route setup slower than `timeouts.readyMs` now fails the capture too. Run it again, or raise `timeouts.readyMs` for a slow app.

Docs: https://noctcore.github.io/showcase-kit/guides/web-apps/#make-captures-repeatable-freeze
