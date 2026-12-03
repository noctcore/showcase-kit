import type { Page } from 'playwright';
import type { ResolvedWebConfig } from './config/types.js';
import { ShowcaseError } from './errors.js';

// A known Chromium hang (showcase-kit #45): in the headless shell Playwright launches by default, a page that opens a
// popup while a cross-origin frame is loading can keep that frame from ever finishing while a DevTools client is
// attached, so the page never fires `load`. Every automation client attaches, so the kit cannot avoid it; it names
// the cause instead of a bare timeout. Seen with the headless shell of Chromium 145 and later; not seen to hang on full
// Chromium in the kit's runs.

const CHROMIUM_ISSUE = 'https://issues.chromium.org/issues/581925564';
const PLAYWRIGHT_ISSUE = 'https://github.com/microsoft/playwright/issues/43629';

/** How long the kit asks a frame for its `readyState` after a timeout; a stuck frame may not answer. */
const FRAME_STATE_MS = 1_000;

/**
 * Run a navigation (`goto`, `reload`, `waitForLoadState`). With `target.waitUntil` at `domcontentloaded` or `commit` the
 * page's `load` is not waited for, so the hang below does not stall it (a frame that never finishes only delays `load`).
 * When a wait for `load` or the document times out after the page
 * opened a popup while a cross-site frame was still loading, throw a `ShowcaseError` that says so (naming the Chromium
 * hang when the kit launched the headless shell), with the timeout as its `cause`; any other error is rethrown as it is.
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
    const frame = await loadingCrossSiteFrame(page);
    if (frame === undefined) throw error;
    throw new ShowcaseError(loadHangMessage(config, timeoutMs, popups[0]?.url() ?? '', frame), { cause: error });
  } finally {
    page.off('popup', onPopup);
  }
}

/**
 * The URL of a frame of `page` from another site than the page whose document reports that it is still loading
 * (`loading` or `interactive`). A frame whose state cannot be read in time does not count: the kit only names the
 * hang when it saw it.
 */
async function loadingCrossSiteFrame(page: Page): Promise<string | undefined> {
  const main = page.mainFrame();
  const site = siteOf(main.url());
  for (const frame of page.frames()) {
    if (frame === main) continue;
    const frameSite = siteOf(frame.url());
    if (frameSite === undefined || frameSite === site) continue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const state = await Promise.race([
      frame.evaluate(() => document.readyState).catch(() => 'unknown'),
      new Promise<string>(resolve => {
        timer = setTimeout(() => resolve('unknown'), FRAME_STATE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (state === 'loading' || state === 'interactive') return frame.url();
  }
  return undefined;
}

/**
 * The site of an http(s) URL as Chromium's site isolation sees it, scheme plus registrable domain, or nothing for
 * `about:blank`, `data:` and the like. Without a public suffix list the registrable domain is approximated: an IP
 * address or a single-label host (`localhost`) is its own site, any other host keeps its last two labels. That counts
 * `a.github.io` and `b.github.io` (different sites to Chromium) as one site, so the kit errs toward the plain timeout.
 */
export function siteOf(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(parsed.protocol)) return undefined;
  const host = parsed.hostname;
  const literal = host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const labels = host.split('.');
  const domain = literal || labels.length < 2 ? host : labels.slice(-2).join('.');
  return `${parsed.protocol}//${domain}`;
}

/** One line, so it survives the per-shot failure list, which keeps only the first line of a message. */
function loadHangMessage(config: ResolvedWebConfig, timeoutMs: number, popup: string, frame: string): string {
  const { channel, executablePath, headless } = config.browser;
  // Only the default launch uses the headless shell; a channel, an executable or a cdp target is another build.
  const defaultShell = config.target.mode === 'url' && channel === undefined && executablePath === undefined && headless !== false;
  const what = `The page never fired load within ${String(timeoutMs)}ms: it opened a popup (${popup}) while the cross-site frame ${frame} was still loading.`;
  const slow = 'If the frame is only slow, raise timeouts.readyMs (or timeouts.shotMs for a shot).';
  const wait = config.target.waitUntil === 'load' ? "Or set target.waitUntil: 'domcontentloaded' so the kit does not wait for load." : '';
  if (!defaultShell) return `${what} Keep the page from opening the popup during captures. ${wait ? `${wait} ` : ''}${slow}`;
  return (
    `${what} Chromium's headless shell can keep such a frame from ever finishing while automation is attached ` +
    `(${CHROMIUM_ISSUE}, ${PLAYWRIGHT_ISSUE}). Launch full Chromium instead of the headless shell with ` +
    `browser: { channel: 'chromium' }, which \`npx playwright install chromium\` also installs, or keep the ` +
    `page from opening the popup during captures. ${wait ? `${wait} ` : ''}${slow}`
  );
}
