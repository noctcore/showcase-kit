---
'@noctcore/showcase-kit': patch
---

The web fonts warning no longer says the page has not fired `load`, which was wrong for a page that had fired it and only had slow fonts. It now says the fonts did not settle within 3000ms and that the wait is limited because `target.waitUntil` is not `load`. The config reference now describes `target.waitUntil` separately for url and cdp mode.
