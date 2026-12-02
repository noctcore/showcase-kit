---
"@noctcore/showcase-kit": minor
---

Web apps and Electron: a new optional `freeze` block makes captures repeatable without hand-written `setup` code. `time` stops the clock at a fixed instant, `timezone` and `userAgent` pin what the page sees, `network: 'local-only'` (or `{ allow: [...] }`) blocks every request that would leave the machine, WebSockets included, `localStorage` seeds entries before the app's first script (`{lang}` in a value becomes the language), `pointer: 'parked'` rests the pointer where it hovers nothing, `reloadPerShot` starts every shot from a fresh load, and `random` seeds `Math.random` (opt in, since it can repeat ids). It runs before `setup`, which stays the escape hatch. A config without `freeze` captures exactly as before; tty and image mode reject the block. In cdp mode the kit reloads the attached page once to apply it; see the Electron guide for what it can and cannot do in a running app.
