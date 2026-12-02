import type { BrowserContext, BrowserContextOptions, CDPSession, Page } from 'playwright';
import type { ResolvedFreeze } from './config/types.js';

// What `freeze` does to a page. In url mode it goes on the browser context before the first page load, so nothing
// needs a reload. In cdp mode the page is already running: the kit applies it to that page and reloads once.

/** Where `freeze` applies: the whole context in url mode, the one captured page in cdp mode. */
type Scope = Pick<BrowserContext, 'route' | 'routeWebSocket' | 'addInitScript' | 'clock' | 'unrouteAll'>;

/** Undoes what can be undone in a running app. */
type Undo = () => Promise<void>;

const BLOCKED_CLOSE = { code: 1008, reason: 'blocked by freeze.network' };

/** Host names that never leave the machine. `URL.hostname` keeps the brackets of an IPv6 address. */
function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname)
  );
}

const NETWORK_SCHEMES = ['http:', 'https:', 'ws:', 'wss:'];

/**
 * Whether a request matches one `freeze.network.allow` entry: the same scheme, host and port, no user info, and a path
 * that equals the entry's path or continues it after a `/`. A host is never matched by its prefix, so
 * `https://cdn.example.com` does not let `https://cdn.example.com.evil.dev` or `https://cdn.example.com@evil.dev` through.
 */
export function matchesAllow(request: URL, entry: string): boolean {
  let allow: URL;
  try {
    allow = new URL(entry);
  } catch {
    return false;
  }
  if (request.username !== '' || request.password !== '' || allow.username !== '' || allow.password !== '') return false;
  if (request.protocol !== allow.protocol || request.host !== allow.host) return false;
  const path = allow.pathname;
  if (path === '/' || request.pathname === path) return true;
  return request.pathname.startsWith(path.endsWith('/') ? path : `${path}/`);
}

/**
 * True when `freeze.network` blocks this URL: an http(s) or ws(s) request to a host that is not loopback, not one of
 * `localHosts` (the target's `host:port`), and not matched by an `allow` entry. Other schemes (`data:`, `blob:`,
 * `file:`, an Electron app's own protocol) never leave the machine and pass. A URL that does not parse is blocked.
 */
export function isBlocked(url: string, allow: readonly string[], localHosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (!NETWORK_SCHEMES.includes(parsed.protocol)) return false;
  if (isLoopback(parsed.hostname) || localHosts.includes(parsed.host)) return false;
  return !allow.some(entry => matchesAllow(parsed, entry));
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
 * Apply everything in `freeze` that is not tied to the language: network blocking, the clock and the random seed.
 * Returns an undo for cdp mode.
 */
export async function freezeScope(scope: Scope, freeze: ResolvedFreeze, localHosts: string[]): Promise<Undo> {
  const handles: unknown[] = [];
  const { network } = freeze;
  if (network !== undefined) {
    const blocked = (url: URL): boolean => isBlocked(url.href, network, localHosts);
    await scope.route(blocked, route => route.abort('blockedbyclient'));
    await scope.routeWebSocket(blocked, socket => socket.close(BLOCKED_CLOSE));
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
 * Block every hop of a redirect chain, on one page. Playwright's routes see only the first request of a chain and let
 * the browser follow a redirect from a local URL to a remote host, so the request reaches it. The DevTools `Fetch`
 * domain pauses each hop before it is sent, redirects included, and this fails the hops `freeze.network` blocks.
 */
export async function blockRedirects(cdp: CDPSession, network: readonly string[], localHosts: string[]): Promise<void> {
  cdp.on('Fetch.requestPaused', event => {
    const params = isBlocked(event.request.url, network, localHosts)
      ? cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
      : cdp.send('Fetch.continueRequest', { requestId: event.requestId });
    // The page may close or navigate away while a request is paused.
    params.catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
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
export async function reloadForShot(page: Page, freeze: ResolvedFreeze | undefined, timeout: number): Promise<boolean> {
  if (!freeze?.reloadPerShot) return false;
  await page.reload({ waitUntil: 'load', timeout });
  return true;
}

/** After a shot's navigation: rest the pointer where `freeze.pointer` says. */
export async function parkPointer(page: Page, freeze: ResolvedFreeze | undefined): Promise<void> {
  if (!freeze?.pointer) return;
  await page.mouse.move(freeze.pointer.x, freeze.pointer.y);
}
