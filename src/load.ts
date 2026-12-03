import type { Page } from 'playwright';
import type { ResolvedWebConfig } from './config/types.js';
import { ShowcaseError } from './errors.js';

// A known Chromium hang (showcase-kit #45): in the headless shell Playwright launches by default, a page that opens a
// popup while a cross-origin frame is loading can keep that frame from ever finishing while a DevTools client is
// attached, so the page never fires `load`. Every automation client attaches, so the kit cannot avoid it; it names
// the cause instead of a bare timeout. Seen with the headless shell of Chromium 145 and later; full Chromium does not
// hang.

const CHROMIUM_ISSUE = 'https://issues.chromium.org/issues/581925564';
const PLAYWRIGHT_ISSUE = 'https://github.com/microsoft/playwright/issues/43629';

/** How long the kit asks a frame for its `readyState` after a timeout; a stuck frame may not answer. */
const FRAME_STATE_MS = 1_000;

/**
 * Run a navigation that waits for `load` (`goto`, `reload`, `waitForLoadState`). When it times out after the page
 * opened a popup while a cross-origin frame was still loading, throw a `ShowcaseError` that names the Chromium hang
 * and what to do; any other error is rethrown as it is.
 */
export async function waitForLoad<T>(page: Page, config: ResolvedWebConfig, timeoutMs: number, load: () => Promise<T>): Promise<T> {
  const popups: Page[] = [];
  const onPopup = (popup: Page): void => {
    popups.push(popup);
  };
  page.on('popup', onPopup);
  try {
    return await load();
  } catch (error) {
    if ((error as Error | undefined)?.name !== 'TimeoutError' || popups.length === 0) throw error;
    const frame = await loadingCrossOriginFrame(page);
    if (frame === undefined) throw error;
    throw new ShowcaseError(loadHangMessage(config, timeoutMs, popups[0]?.url() ?? '', frame));
  } finally {
    page.off('popup', onPopup);
  }
}

/** The URL of a frame of `page` from another origin than the page whose document has not finished loading. */
async function loadingCrossOriginFrame(page: Page): Promise<string | undefined> {
  const main = page.mainFrame();
  const origin = originOf(main.url());
  for (const frame of page.frames()) {
    if (frame === main) continue;
    const frameOrigin = originOf(frame.url());
    if (frameOrigin === undefined || frameOrigin === origin) continue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const state = await Promise.race([
      frame.evaluate(() => document.readyState).catch(() => 'unknown'),
      new Promise<string>(resolve => {
        timer = setTimeout(() => resolve('unknown'), FRAME_STATE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (state !== 'complete') return frame.url();
  }
  return undefined;
}

/** The origin of an http(s) URL, or nothing for `about:blank`, `data:` and the like. */
function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** One line, so it survives the per-shot failure list, which keeps only the first line of a message. */
function loadHangMessage(config: ResolvedWebConfig, timeoutMs: number, popup: string, frame: string): string {
  const { channel, executablePath, headless } = config.browser;
  // Only the default launch uses the headless shell; a channel, an executable or a cdp target is another build.
  const defaultShell = config.target.mode === 'url' && channel === undefined && executablePath === undefined && headless !== false;
  // Full Chromium isolates a cross-site frame in a target of its own, which freeze.network does not hold yet (#61).
  const caveat = config.freeze?.network === undefined ? '' : ' (with freeze.network, read the known limits in the web apps guide first)';
  const fix = defaultShell
    ? "Launch full Chromium instead of the headless shell with browser: { channel: 'chromium' }" +
      `${caveat}, which \`npx playwright install chromium\` also installs, or keep the page from opening the popup during captures.`
    : 'Keep the page from opening the popup during captures.';
  return (
    `The page never fired load within ${String(timeoutMs)}ms: it opened a popup (${popup}) while the cross-origin ` +
    `frame ${frame} was still loading. Chromium's headless shell can keep such a frame from ever finishing while ` +
    `automation is attached (${CHROMIUM_ISSUE}, ${PLAYWRIGHT_ISSUE}). ${fix} If the frame is only slow, raise ` +
    'timeouts.readyMs (or timeouts.shotMs for a shot).'
  );
}
