import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ShowcaseError } from './errors.js';
import { log } from './log.js';

// `freeze.network` below Playwright's routes. The routes see only the first request of a redirect chain and nothing a
// shared worker sends, so the kit also opens a DevTools connection of its own and holds each target it covers with
// `Fetch` on that target's own session: blocked requests fail before they are sent, the rest continue untouched. It never
// answers a request itself, so nothing that is allowed changes.
//
// Covered: the pages the kit holds (every page in url mode, held before its first navigation; the captured page in cdp
// mode), whose own `Fetch` also sees the requests of their in-process frames (cross-origin ones too, in the headless
// shell) and of their dedicated and nested workers; their out-of-process frames (a cross-site frame under site
// isolation, as in full Chromium, Chrome, Edge and Electron), which have targets of their own and are held the same way
// from the page's auto-attach; and every shared worker that starts while the kit is attached (held on its first line).
// Popups of a held page are held too, but Chromium can let a popup's first requests go before the kit's session is in
// place, so they are not guaranteed. In cdp mode, the app's other windows and shared workers that were already running
// are left alone, and an Electron `<webview>` guest (a target of type `webview`, outside the `iframe` filter) is not
// held.
// WebSockets never pass through `Fetch`: Playwright's `routeWebSocket` and a `WebSocketStream` guard block the page's;
// workers' are not blocked.
//
// A target the kit could not hold (its `Fetch.enable` or frame auto-attach failed, for example on the command timeout)
// is still resumed, so the app does not hang, but it then runs with the network open. The failure is recorded before
// the target is resumed, and the kit warns with its URL; `check` fails every later shot (waiting for a report still in
// flight), and the capture checks once more after its last shot, after every hold still in flight has settled, so no
// image the leak may show is kept.
//
// The kit attaches with flattened sessions, which Playwright's `CDPSession` cannot address, so it speaks the protocol
// over its own WebSocket. Closing that socket, or the kit dying, detaches every session it opened.

/**
 * True when `freeze.network` blocks this URL: an http(s) or ws(s) request to a host that is not loopback, not one of
 * `localHosts` (the target's `host:port`), and not matched by an `allow` entry. Other schemes (`data:`, `blob:`,
 * `file:`, an Electron app's own protocol) never leave the machine and pass. A URL that does not parse is blocked.
 *
 * An allow entry matches when scheme, host and port are the same, neither side has user info, and the request path
 * equals the entry's path or continues it after a `/`. A path-scoped entry never matches a path with an encoded slash
 * or backslash (`%2f`, `%5c`), an encoded percent sign (`%25`, which a second decoding turns into either), or a `;`
 * (a path parameter some servers strip), since a server may read any of them as a path outside the entry's.
 *
 * Self-contained on purpose: the kit also runs its source in the page, to guard `WebSocketStream`, so it may not use
 * anything from outside its own body.
 */
export function isBlocked(url: string, allow: readonly string[], localHosts: readonly string[]): boolean {
  let request: URL;
  try {
    request = new URL(url);
  } catch {
    return true;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(request.protocol)) return false;
  // `URL.hostname` keeps the brackets of an IPv6 address.
  const host = request.hostname;
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
  if (loopback || localHosts.includes(request.host)) return false;
  return !allow.some(entry => {
    let scope: URL;
    try {
      scope = new URL(entry);
    } catch {
      return false;
    }
    if (request.username !== '' || request.password !== '' || scope.username !== '' || scope.password !== '') return false;
    if (request.protocol !== scope.protocol || request.host !== scope.host) return false;
    const path = scope.pathname;
    if (path === '/') return true;
    if (/%(2f|5c|25)|;/i.test(request.pathname)) return false;
    return request.pathname === path || request.pathname.startsWith(path.endsWith('/') ? path : `${path}/`);
  });
}

/**
 * What a held page or frame auto-attaches to: its out-of-process frames, paused until the kit holds them, over the
 * kit's flattened connection.
 */
const FRAMES = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe' }] };

/** How long the kit waits on any one DevTools command. */
const COMMAND_MS = 10_000;

/** How many generations of holds still in flight `check(true)` waits for. */
const SETTLE_ROUNDS = 8;

/** How often, and how far apart, the kit asks for the URL of a target it could not hold, to name it. */
const URL_ATTEMPTS = 20;
const URL_WAIT_MS = 100;

/** A DevTools message: a reply to a command, or an event from the browser or one of the kit's sessions. */
interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
  sessionId?: string;
}

/** The kit's own DevTools connection, speaking the flattened protocol (every session over one socket). */
class DevTools {
  private nextId = 1;
  private readonly pending = new Map<number, (message: Message) => void>();

  private constructor(
    private readonly socket: WebSocket,
    private readonly onEvent: (message: Message) => void,
  ) {
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.id === undefined) onEvent(message);
      else this.pending.get(message.id)?.(message);
    });
    socket.addEventListener('close', () => {
      for (const settle of this.pending.values()) settle({ error: { message: 'The DevTools connection closed.' } });
    });
  }

  static async open(url: string, onEvent: (message: Message) => void): Promise<DevTools> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Could not open ${url}.`)), { once: true });
    });
    return new DevTools(socket, onEvent);
  }

  async send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<Message>(resolve => {
      this.pending.set(id, resolve);
      timer = setTimeout(() => resolve({ error: { message: `${method} got no reply.` } }), COMMAND_MS);
    });
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    const message = await reply;
    clearTimeout(timer);
    this.pending.delete(id);
    if (message.error) throw new Error(`${method}: ${message.error.message}`);
    return message.result ?? {};
  }

  close(): void {
    this.socket.close();
  }
}

/** The fields of `Target.attachedToTarget` the kit reads. */
interface Attached {
  sessionId: string;
  waitingForDebugger: boolean;
  targetInfo: { targetId: string; type: string; url?: string; openerId?: string };
}

/** What `freezeNetwork` holds to `freeze.network`. */
export interface NetworkScope {
  /** The browser's DevTools WebSocket URL. */
  endpoint: string;
  /** The allow URLs. */
  network: readonly string[];
  /** The target's own `host:port`, which is never blocked. */
  localHosts: readonly string[];
  /** url mode: hold every new page. cdp mode: only the pages passed to `hold` and the popups they open. */
  everyPage: boolean;
  /**
   * url mode: the id of a browser context the kit created over Playwright's own pipe, which only the launched browser
   * can know, so the endpoint must list it before anything is held: another program may have taken the port between
   * `freePort` and the launch. `null` in cdp mode, where both connections use the user's own `cdpUrl`.
   */
  mark: string | null;
  /** url mode: the DevTools port the kit picked, checked by `refuseLoopbackFallback`. `null` in cdp mode. */
  port: number | null;
}

/** A running `freezeNetwork`. */
export interface NetworkFreeze {
  /** Hold a page (by target id) to `freeze.network`, and resolve once its requests are intercepted. */
  hold(targetId: string): Promise<void>;
  /**
   * Reject when a page, popup, frame or shared worker the kit should have held could not be held and so ran with the
   * network open, after any such report still in flight. With `settle`, first wait for every hold still in flight to
   * finish, so a hold that fails after the last shot is reported too. The capture calls it around every shot, and with
   * `settle` after the last shot of each language.
   */
  check(settle?: boolean): Promise<void>;
  /** Detach every session the kit opened and close its connection. */
  undo(): Promise<void>;
}

/**
 * Hold pages, the popups they open and every shared worker that starts from now on to `freeze.network`, over a
 * DevTools connection of the kit's own. A page's own `Fetch` also sees the requests of its frames (cross-origin ones
 * included) and of its dedicated and nested workers. Throws when the connection cannot be opened, so a capture never
 * runs with the network open by mistake. The undo leaves nothing attached, paused or intercepted.
 */
export async function freezeNetwork(scope: NetworkScope): Promise<NetworkFreeze> {
  const { network, localHosts } = scope;
  /** Pages held or being held, by target id. */
  const held = new Map<string, Promise<void>>();
  const sessions = new Set<string>();
  /** Set once `undo` starts: a frame that attaches from then on is let go instead of held. */
  let closing = false;
  /**
   * Targets the kit could not hold, each as `<kind> <url> (<reason>)`, once: a frame the app loads again (a reload
   * in cdp mode) is a new target with the same URL.
   */
  const unheld = new Set<string>();
  /** Failures being reported (the kit is still asking for the target's URL): `check` waits for them. */
  const reporting = new Set<Promise<void>>();
  const work = new Set<Promise<void>>();
  const track = (job: Promise<void>): Promise<void> => {
    const done = job.catch(() => {}).finally(() => work.delete(done));
    work.add(done);
    return job;
  };

  let devtools: DevTools | undefined;
  const send = async (method: string, params: object, sessionId?: string): Promise<Record<string, unknown>> => {
    if (!devtools) throw new Error('The DevTools connection is not open.');
    return devtools.send(method, params, sessionId);
  };

  /**
   * Intercept a target's requests, then let it run if it waits. A page or frame also attaches the kit to its
   * out-of-process frames (a cross-site iframe under site isolation, as in full Chromium, Chrome and Edge), which have
   * targets of their own that its `Fetch` does not see.
   */
  const intercept = async (sessionId: string, resume: boolean, frames: boolean, info?: Attached['targetInfo']): Promise<void> => {
    sessions.add(sessionId);
    try {
      await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
      if (frames) {
        await send('Target.setAutoAttach', FRAMES, sessionId);
      }
    } catch (error) {
      // Recorded before the target is resumed below, so no `check` can pass in between.
      if (info) report(sessionId, info, error as Error);
      throw error;
    } finally {
      if (resume) await send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    }
  };
  /**
   * After a target could not be held: the URL it runs, or `undefined` when it was gone before it ran. Only the first
   * answer decides that: its query is sent before the target is resumed, so a detached session or "No target with
   * given id" then means nothing ran unheld. A frame or popup attaches before its first navigation, so the kit asks
   * again for a while until the URL is known; once the target has been resumed, it ran, so a target that goes away
   * after that is still reported, named by its last known URL or its id. Any other answer fails closed.
   */
  const runningUrl = async (sessionId: string, targetId: string): Promise<string | undefined> => {
    let url = '';
    for (let attempt = 0; attempt < URL_ATTEMPTS && (url === '' || url === 'about:blank'); attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, URL_WAIT_MS));
      if (!sessions.has(sessionId)) {
        if (attempt === 0) return undefined;
        break;
      }
      try {
        const { targetInfo } = (await send('Target.getTargetInfo', { targetId })) as { targetInfo?: { url?: string } };
        url = targetInfo?.url || url;
      } catch (error) {
        if (attempt === 0 && /No target with given id/i.test((error as Error).message)) return undefined;
        break;
      }
    }
    return url === '' ? `(target ${targetId})` : url;
  };
  /**
   * A target that could not be held: name it in `unheld` and a warning once its URL is known, unless it is gone. The
   * report is in `reporting` (which `check` waits for) and in `work` (which `undo` waits for) from the start.
   */
  const report = (sessionId: string, info: Attached['targetInfo'], error: Error): void => {
    const job = (async () => {
      const url = await runningUrl(sessionId, info.targetId);
      if (url === undefined) return;
      const kind = info.type === 'iframe' ? 'frame' : info.type === 'shared_worker' ? 'shared worker' : info.openerId === undefined ? 'page' : 'popup';
      const entry = `${kind} ${url} (${error.message})`;
      if (unheld.has(entry)) return;
      unheld.add(entry);
      log.warn(`  freeze.network could not hold the ${entry}; it runs with the network open, so no shot is taken from now on.`);
    })();
    const settled = job.catch(() => {}).finally(() => reporting.delete(settled));
    reporting.add(settled);
    track(settled);
  };
  /** Hold an attached target, and report it when that fails while the target still runs. */
  const holdAttached = (sessionId: string, resume: boolean, frames: boolean, info: Attached['targetInfo']): Promise<void> =>
    intercept(sessionId, resume, frames, info);
  /** A target the kit does not hold: let it run and drop the session. */
  const release = async (sessionId: string, resume: boolean): Promise<void> => {
    if (resume) await send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    await send('Target.detachFromTarget', { sessionId }).catch(() => {});
  };

  const onEvent = (message: Message): void => {
    const params = message.params ?? {};
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = params as { requestId: string; request: { url: string } };
      const blocked = isBlocked(request.url, network, localHosts);
      // A target may close while one of its requests is paused.
      void send(blocked ? 'Fetch.failRequest' : 'Fetch.continueRequest', blocked ? { requestId, errorReason: 'BlockedByClient' } : { requestId }, message.sessionId).catch(() => {});
      return;
    }
    if (message.method === 'Target.detachedFromTarget') {
      const { sessionId } = params as { sessionId: string };
      sessions.delete(sessionId);
      return;
    }
    if (message.method !== 'Target.attachedToTarget') return;
    const { sessionId, waitingForDebugger, targetInfo } = params as unknown as Attached;
    const { targetId, type, openerId } = targetInfo;
    if (message.sessionId !== undefined) {
      // An out-of-process frame of a held page or frame, from its own auto-attach: part of what is held, including a
      // frame that was already running when the kit attached to its page. While the kit lets go, it only resumes it.
      track(closing ? release(sessionId, waitingForDebugger) : holdAttached(sessionId, waitingForDebugger, true, targetInfo));
      return;
    }
    if (attaching.has(targetId)) {
      // The kit's own attach in `hold`, which owns the session.
      return;
    }
    if (!waitingForDebugger) {
      // Already running when the kit attached: left alone.
      track(release(sessionId, false));
    } else if (type === 'shared_worker') {
      track(holdAttached(sessionId, true, false, targetInfo));
    } else if (scope.everyPage || (openerId !== undefined && held.has(openerId))) {
      held.set(targetId, track(holdAttached(sessionId, true, true, targetInfo)));
    } else {
      track(release(sessionId, true));
    }
  };
  /** Pages `hold` is attaching to: their attach event arrives before the reply that names the session. */
  const attaching = new Set<string>();

  try {
    devtools = await DevTools.open(scope.endpoint, onEvent);
  } catch (error) {
    throw new ShowcaseError(
      `freeze.network needs a DevTools connection of the kit's own and could not open one at ${scope.endpoint} ` +
        `(${(error as Error).message}). The capture did not run with the network open.`,
    );
  }
  if (scope.mark !== null) {
    const listed = await send('Target.getBrowserContexts', {}).catch(() => ({}));
    const ids = (listed as { browserContextIds?: unknown }).browserContextIds;
    if (!Array.isArray(ids) || !ids.includes(scope.mark)) {
      devtools?.close();
      throw new ShowcaseError(
        `freeze.network found a DevTools endpoint at ${scope.endpoint} that is not the browser the kit launched; ` +
          'another program may have taken the port. The capture did not run with the network open. Run it again.',
      );
    }
  }
  if (scope.port !== null) {
    try {
      await refuseLoopbackFallback(scope.port);
    } catch (error) {
      devtools?.close();
      throw error;
    }
  }
  const undo = async (): Promise<void> => {
    closing = true;
    const off = { autoAttach: false, waitForDebuggerOnStart: false };
    await send('Target.setAutoAttach', off).catch(() => {});
    await Promise.all(work);
    for (const sessionId of sessions) await send('Target.detachFromTarget', { sessionId }).catch(() => {});
    devtools?.close();
  };
  const hold = async (targetId: string): Promise<void> => {
    let job = held.get(targetId);
    if (!job) {
      attaching.add(targetId);
      job = (async () => {
        try {
          const { sessionId } = (await send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: unknown };
          if (typeof sessionId !== 'string') throw new Error(`No session for page ${targetId}.`);
          await intercept(sessionId, false, true);
        } finally {
          attaching.delete(targetId);
        }
      })();
      held.set(targetId, track(job));
    }
    try {
      await withTimeout(job, 'no reply in time');
    } catch (error) {
      throw new ShowcaseError(
        `freeze.network could not hold page ${targetId} (${(error as Error).message}). The capture did not run with the network open.`,
      );
    }
  };
  const check = async (settle = false): Promise<void> => {
    // Holds that attach while the kit waits are waited for too, a few generations deep (frames of frames).
    for (let round = 0; settle && round < SETTLE_ROUNDS && work.size > 0; round++) await Promise.all(work);
    while (reporting.size > 0) await Promise.all(reporting);
    if (unheld.size === 0) return;
    throw new ShowcaseError(
      `freeze.network could not hold the ${[...unheld].join('; the ')}, so it ran with the network open; no shot is taken after that. Run the capture again.`,
    );
  };
  try {
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: 'page' }, { type: 'shared_worker' }],
    });
  } catch (error) {
    await undo();
    throw error;
  }
  return { hold, check, undo };
}

/** `promise`, or a rejection with `message` after the command timeout. */
async function withTimeout(promise: Promise<void>, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), COMMAND_MS);
  });
  try {
    await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The browser's DevTools WebSocket URL, from an http(s) endpoint's `/json/version` or a ws(s) URL as it is. */
export async function devToolsEndpoint(url: string): Promise<string> {
  if (/^wss?:/.test(url)) return url;
  const version = `${url.replace(/\/+$/, '')}/json/version`;
  try {
    const response = await fetch(version);
    const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl?: string };
    if (webSocketDebuggerUrl) return webSocketDebuggerUrl;
  } catch {
    // Reported below.
  }
  throw new ShowcaseError(`freeze.network could not read the browser's DevTools endpoint from ${version}.`);
}

/**
 * How long `refuseLoopbackFallback` waits for `[::1]`. A Chromium DevTools server answers `/json/version` in
 * milliseconds and a closed port refuses at once, so only a listener that accepts and never answers waits this long.
 */
export const LOOPBACK_PROBE_MS = 2_000;

/**
 * url mode: refuse when `[::1]:<port>` also answers `/json/version`. Chromium binds its DevTools port on `[::1]` only
 * when `127.0.0.1` was taken, so an answer there means `127.0.0.1` is not the launched browser. A listener that stalls
 * past `LOOPBACK_PROBE_MS` passes: it is not a Chromium DevTools server, so the launched browser is not on `[::1]`.
 */
export async function refuseLoopbackFallback(port: number): Promise<void> {
  const url = `http://[::1]:${String(port)}/json/version`;
  const answered = await fetch(url, { signal: AbortSignal.timeout(LOOPBACK_PROBE_MS) }).then(
    async response => {
      await response.body?.cancel();
      return true;
    },
    () => false,
  );
  if (answered) {
    throw new ShowcaseError(
      `freeze.network found the DevTools port ${String(port)} taken on 127.0.0.1, and the launched browser also answers ` +
        'on [::1]; another program may be holding the port. The capture did not run with the network open. Run it again.',
    );
  }
}

/** A free loopback port for the url-mode browser's DevTools endpoint, which only `freeze.network` asks for. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Runs in the page: a `WebSocketStream` to a blocked URL, which `routeWebSocket` does not see, fails as a refused
 * connection does (its `opened` and `closed` reject) instead of connecting.
 */
function guardWebSocketStream(blocked: typeof isBlocked, allow: readonly string[], localHosts: readonly string[]): void {
  const scope = globalThis as unknown as { WebSocketStream?: new (url: string, options?: unknown) => unknown };
  const original = scope.WebSocketStream;
  if (original === undefined) return;
  const guarded = new Proxy(original, {
    construct(target, args: unknown[], newTarget: unknown) {
      const href = new URL(String(args[0]), location.href).href;
      if (!blocked(href, allow, localHosts)) return Reflect.construct(target, args, newTarget as typeof target) as object;
      const error = new DOMException(`${href} is blocked by freeze.network`, 'NetworkError');
      const refused = Promise.reject(error);
      refused.catch(() => {});
      const stream = Object.create(target.prototype as object) as Record<string, unknown>;
      Object.defineProperties(stream, {
        url: { value: href },
        opened: { value: refused },
        closed: { value: refused },
        close: { value: () => {} },
      });
      return stream;
    },
  });
  // `WebSocketStream.prototype.constructor` would still reach the unguarded constructor; point it at the guard, as
  // non-enumerable as the original.
  Object.defineProperty(original.prototype, 'constructor', {
    value: guarded,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  scope.WebSocketStream = guarded;
}

/** The `WebSocketStream` guard as an init script for the page. */
export function webSocketStreamGuard(network: readonly string[], localHosts: readonly string[]): string {
  const args = [network, localHosts].map(value => JSON.stringify(value)).join(', ');
  return `(${guardWebSocketStream.toString()})((${isBlocked.toString()}), ${args});`;
}
