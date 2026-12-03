---
"@noctcore/showcase-kit": minor
---

New `target.waitUntil` option (`'load'`, `'domcontentloaded'` or `'commit'`, default `'load'`) for url and cdp mode pages whose `load` is late or never fires.

It sets what the first load, the reload `freeze` makes in cdp mode, `freeze.reloadPerShot` and every shot's `nav` `goto` wait for. The `ready` selector, a shot's `waitFor` and the network idle wait still run after it, so with `'commit'` set `ready` to something the page renders. After `setup` the kit waits for `load`, or for `domcontentloaded` with either of the other two values. With either of them the kit also takes the screenshot through Chromium's own capture and gives up waiting for fonts after 3 s, since older Chromiums (seen with Playwright 1.54 and 1.58, not 1.65) hold `document.fonts.ready` and Playwright's screenshot until `load` fires (the pixels match the default capture). Existing configs are unchanged. In tty and image mode the key is an error, like the other web target keys.

The load hang message (a popup opened while a cross-site frame is loading) now also suggests `target: { waitUntil: 'domcontentloaded' }` as a workaround.

Docs: https://noctcore.github.io/showcase-kit/guides/web-apps/#known-limits
