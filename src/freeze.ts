import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, Page } from 'playwright';
import type { ResolvedFreeze } from './config/types.js';
import { isBlocked, webSocketStreamGuard } from './freeze-network.js';

export { devToolsEndpoint, freePort, freezeNetwork, isBlocked, type NetworkFreeze } from './freeze-network.js';

// What `freeze` does to a page. In url mode it goes on the browser context before the first page load, so nothing
// needs a reload. In cdp mode the page is already running: the kit applies it to that page and reloads once.

/** Where `freeze` applies: the whole context in url mode, the one captured page in cdp mode. */
type Scope = Pick<BrowserContext, 'route' | 'routeWebSocket' | 'addInitScript' | 'clock' | 'unrouteAll'>;

/** Undoes what can be undone in a running app. */
type Undo = () => Promise<void>;

const BLOCKED_CLOSE = { code: 1008, reason: 'blocked by freeze.network' };

/** A page's DevTools target id. */
export async function targetIdOf(page: Page): Promise<string> {
  const session = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    return targetInfo.targetId;
  } finally {
    await session.detach().catch(() => {});
  }
}

/**
 * Run `use` with the id of a fresh, empty browser context created over Playwright's own pipe to `browser`: an id that
 * only that browser knows, so a DevTools endpoint that lists it is that browser. The context is disposed afterwards.
 */
export async function withBrowserMark<T>(browser: Browser, use: (mark: string) => Promise<T>): Promise<T> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { browserContextId } = await session.send('Target.createBrowserContext', {});
    try {
      return await use(browserContextId);
    } finally {
      await session.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
  } finally {
    await session.detach().catch(() => {});
  }
}

/** The `host:port` of an http(s) URL, as a one-entry list, or nothing for any other URL. */
export function hostOf(url: string): string[] {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? [parsed.host] : [];
  } catch {
    return [];
  }
}

/**
 * The browser context options `freeze` sets in url mode. Empty when `freeze` is unset, so the context is created
 * exactly as before. Service workers are blocked with the network, because routes do not see their requests.
 */
export function freezeContextOptions(freeze: ResolvedFreeze | undefined): BrowserContextOptions {
  if (!freeze) return {};
  return {
    ...(freeze.timezone === undefined ? {} : { timezoneId: freeze.timezone }),
    ...(freeze.userAgent === undefined ? {} : { userAgent: freeze.userAgent }),
    ...(freeze.network === undefined ? {} : { serviceWorkers: 'block' as const }),
  };
}

/**
 * `localStorage` entries with `{lang}` filled in, as `[key, value]` pairs: an object literal would turn a `__proto__`
 * key into its prototype and drop it. Other braces stay as written.
 */
export function storageEntries(entries: Record<string, string>, lang: string): [string, string][] {
  return Object.entries(entries).map(([key, value]) => [key, value.replaceAll('{lang}', lang)]);
}

/** Runs in the page: Math.random from a seed (mulberry32), the same sequence on every load. */
function seedRandom(seed: number): void {
  let state = seed >>> 0;
  Math.random = function random(): number {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Runs in the page: write the entries before the app's own scripts, in the top frame only. */
function seedStorage(entries: [string, string][]): void {
  if (window !== window.top) return;
  try {
    for (const [key, value] of entries) window.localStorage.setItem(key, value);
  } catch {
    // An opaque origin (about:blank, a sandboxed page) has no localStorage.
  }
}

/** Dispose an init script where Playwright can (it returns a Disposable since 1.56); older versions keep it. */
async function dispose(handle: unknown): Promise<void> {
  const disposable = handle as { dispose?: () => Promise<void> } | undefined;
  await disposable?.dispose?.().catch(() => {});
}

/**
 * Apply everything in `freeze` that is not tied to the language: the page's network blocking (routes for requests,
 * `routeWebSocket` and a `WebSocketStream` guard for sockets), the clock and the random seed. Returns an undo for cdp
 * mode. `freezeNetwork` holds the rest of the targets.
 */
export async function freezeScope(scope: Scope, freeze: ResolvedFreeze, localHosts: string[]): Promise<Undo> {
  const handles: unknown[] = [];
  const { network } = freeze;
  if (network !== undefined) {
    const blocked = (url: URL): boolean => isBlocked(url.href, network, localHosts);
    await scope.route(blocked, route => route.abort('blockedbyclient'));
    await scope.routeWebSocket(blocked, socket => socket.close(BLOCKED_CLOSE));
    handles.push(await scope.addInitScript(webSocketStreamGuard(network, localHosts)));
  }
  if (freeze.time !== undefined) await scope.clock.setFixedTime(freeze.time);
  if (freeze.random !== undefined) handles.push(await scope.addInitScript(seedRandom, freeze.random));
  return async () => {
    if (network !== undefined) await scope.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    for (const handle of handles) await dispose(handle);
  };
}

/** Seed `localStorage` for one language. Returns an undo, which cdp mode calls before the next language. */
export async function freezeStorage(scope: Scope, freeze: ResolvedFreeze, lang: string): Promise<Undo> {
  if (!freeze.localStorage) return async () => {};
  const handle = await scope.addInitScript(seedStorage, storageEntries(freeze.localStorage, lang));
  return () => dispose(handle);
}

/**
 * cdp mode: the time zone and user agent, through the kit's DevTools session on the page. Both overrides belong to that
 * session and end when the kit detaches it after the capture.
 */
export async function freezeEmulation(cdp: CDPSession, freeze: ResolvedFreeze): Promise<void> {
  if (freeze.timezone !== undefined) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: freeze.timezone });
  if (freeze.userAgent !== undefined) await cdp.send('Emulation.setUserAgentOverride', { userAgent: freeze.userAgent });
}

/** cdp mode only: whether the running page needs a reload for `freeze` to reach the app's first script. */
export function needsReload(freeze: ResolvedFreeze, firstLang: boolean): boolean {
  if (freeze.localStorage) return true;
  return firstLang && (freeze.time !== undefined || freeze.random !== undefined || freeze.network !== undefined);
}

/** Before a shot: reload when asked to. Called before the shot's own navigation. */
export async function reloadForShot(
  page: Page,
  freeze: ResolvedFreeze | undefined,
  waitUntil: 'load' | 'domcontentloaded' | 'commit',
  timeout: number,
): Promise<boolean> {
  if (!freeze?.reloadPerShot) return false;
  await page.reload({ waitUntil, timeout });
  return true;
}

/** After a shot's navigation: rest the pointer where `freeze.pointer` says. */
export async function parkPointer(page: Page, freeze: ResolvedFreeze | undefined): Promise<void> {
  if (!freeze?.pointer) return;
  await page.mouse.move(freeze.pointer.x, freeze.pointer.y);
}
