import type { Browser, CDPSession } from 'playwright';

// `freeze.network` for the whole browser, not one page. Playwright's routes see only the first request of a redirect
// chain and nothing a shared worker sends, so the kit also intercepts at the browser level over the DevTools protocol:
// `Fetch` on the browser session pauses every request of every target (pages, frames, dedicated and shared workers),
// redirect hops included, and fails the blocked ones before they are sent. WebSockets do not pass through `Fetch`:
// pages get Playwright's `routeWebSocket`, and workers get a guard on their `WebSocket` constructor that runs before
// their own first line.

/**
 * True when `freeze.network` blocks this URL: an http(s) or ws(s) request to a host that is not loopback, not one of
 * `localHosts` (the target's `host:port`), and not matched by an `allow` entry. Other schemes (`data:`, `blob:`,
 * `file:`, an Electron app's own protocol) never leave the machine and pass. A URL that does not parse is blocked.
 *
 * An allow entry matches when scheme, host and port are the same, neither side has user info, and the request path
 * equals the entry's path or continues it after a `/`. A path-scoped entry never matches a path with an encoded slash
 * or backslash (`%2f`, `%5c`), which a server may decode into a path outside the entry's.
 *
 * Self-contained on purpose: the kit also runs its source inside shared workers, so it may not use anything from
 * outside its own body.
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
    if (/%(2f|5c)/i.test(request.pathname)) return false;
    return request.pathname === path || request.pathname.startsWith(path.endsWith('/') ? path : `${path}/`);
  });
}

/** How long the kit waits on a worker that neither answers nor ends. */
const WORKER_REPLY_MS = 5000;

/** Where a guarded worker keeps its own `WebSocket`, so the kit can put it back. */
const ORIGINAL_WEBSOCKET = 'showcase-kit.freeze.WebSocket';

/** Runs in a worker: refuse a blocked WebSocket URL in the constructor, as the browser refuses a bad one. */
function guardWebSockets(
  blocked: typeof isBlocked,
  allow: readonly string[],
  localHosts: readonly string[],
  key: string,
): void {
  const scope = globalThis as unknown as Record<symbol, unknown> & { WebSocket?: typeof WebSocket; location?: Location };
  const symbol = Symbol.for(key);
  if (scope[symbol] !== undefined || scope.WebSocket === undefined) return;
  const original = scope.WebSocket;
  scope[symbol] = original;
  scope.WebSocket = new Proxy(original, {
    construct(target, args: unknown[], newTarget: unknown) {
      const href = new URL(String(args[0]), scope.location?.href).href;
      if (blocked(href, allow, localHosts)) {
        throw new DOMException(`${href} is blocked by freeze.network`, 'SecurityError');
      }
      return Reflect.construct(target, args, newTarget as typeof WebSocket) as WebSocket;
    },
  });
}

/** Runs in a worker: put its own `WebSocket` back. */
function unguardWebSockets(key: string): void {
  const scope = globalThis as unknown as Record<symbol, unknown> & { WebSocket?: unknown };
  const symbol = Symbol.for(key);
  if (scope[symbol] === undefined) return;
  scope.WebSocket = scope[symbol];
  delete scope[symbol];
}

/** The guard as an expression to evaluate in a worker. */
function guardSource(network: readonly string[], localHosts: readonly string[]): string {
  const args = [network, localHosts, ORIGINAL_WEBSOCKET].map(value => JSON.stringify(value)).join(', ');
  return `(${guardWebSockets.toString()})((${isBlocked.toString()}), ${args})`;
}

/**
 * A worker script with the guard in front. A leading `'use strict'` stays first, so the script keeps its strict mode.
 */
export function withGuard(script: string, guard: string): string {
  const prologue = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(['"])use strict\1;?/.exec(script);
  if (!prologue) return `${guard};${script}`;
  const directive = prologue[0].endsWith(';') ? prologue[0] : `${prologue[0]};`;
  return `${directive}${guard};${script.slice(prologue[0].length)}`;
}

/**
 * Commands to the kit's own (not flattened) sessions on workers, sent through `parent`. Each waits for the worker's
 * reply, or until the worker ends or stops answering, so a closed worker never holds the capture up.
 */
function workerMessages(parent: CDPSession): (sessionId: string, method: string, params: object) => Promise<void> {
  let nextId = 1;
  const pending = new Map<number, { sessionId: string; settle: (error?: Error) => void }>();
  parent.on('Target.receivedMessageFromTarget', event => {
    const { id, error, result } = JSON.parse(event.message) as {
      id?: number;
      error?: { message: string };
      result?: { exceptionDetails?: { text: string } };
    };
    const waiting = id === undefined ? undefined : pending.get(id);
    const failure = error?.message ?? result?.exceptionDetails?.text;
    waiting?.settle(failure === undefined ? undefined : new Error(failure));
  });
  parent.on('Target.detachedFromTarget', event => {
    for (const waiting of pending.values()) {
      if (waiting.sessionId === event.sessionId) waiting.settle(new Error('The worker ended.'));
    }
  });
  return async (sessionId, method, params) => {
    const id = nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const replied = new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        pending.delete(id);
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      pending.set(id, { sessionId, settle });
      timer = setTimeout(() => settle(new Error(`${method} got no reply.`)), WORKER_REPLY_MS);
    });
    await parent.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) });
    await replied;
  };
}

/** The parts of `Fetch.requestPaused` the kit reads. */
interface PausedRequest {
  requestId: string;
  request: { url: string };
  responseStatusCode?: number;
  responseErrorReason?: string;
  responseHeaders?: { name: string; value: string }[];
}

/** Undoes `freezeBrowser`. */
export type NetworkUndo = () => Promise<void>;

/**
 * Block `freeze.network` for every target in the browser: pages, frames, dedicated and shared workers, redirect hops
 * included, and the WebSockets of workers (each worker script loaded from the network gets the guard in front, and a
 * shared worker that is already running gets it through a short session). In cdp mode that is the whole app while
 * the kit is attached. The undo turns all of it off, puts each shared worker's `WebSocket` back and detaches the
 * kit's session; a dedicated worker keeps the guard until it ends, as a page keeps its WebSocket blocking until it
 * reloads.
 */
export async function freezeBrowser(browser: Browser, network: readonly string[], localHosts: string[]): Promise<NetworkUndo> {
  const cdp: CDPSession = await browser.newBrowserCDPSession();
  const guard = guardSource(network, localHosts);
  const answer = async (event: PausedRequest): Promise<void> => {
    const { requestId } = event;
    if (event.responseStatusCode === undefined && event.responseErrorReason === undefined) {
      await (isBlocked(event.request.url, network, localHosts)
        ? cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        : cdp.send('Fetch.continueRequest', { requestId }));
      return;
    }
    // A worker's script, or a script it imports: the guard runs first.
    const headers = event.responseHeaders ?? [];
    const type = headers.find(header => header.name.toLowerCase() === 'content-type')?.value ?? '';
    const status = event.responseStatusCode ?? 0;
    if (status < 200 || status > 299 || !/javascript|ecmascript/i.test(type)) {
      await cdp.send('Fetch.continueRequest', { requestId });
      return;
    }
    const { body, base64Encoded } = await cdp.send('Fetch.getResponseBody', { requestId });
    // Worker scripts are always decoded as UTF-8.
    const script = withGuard(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body, guard);
    await cdp.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: status,
      responseHeaders: headers.filter(header => !/^(content-length|content-encoding|transfer-encoding)$/i.test(header.name)),
      body: Buffer.from(script).toString('base64'),
    });
  };
  cdp.on('Fetch.requestPaused', event => {
    // A target may close while one of its requests is paused.
    answer(event).catch(() => cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {}));
  });
  // Every request at the request stage. Worker scripts also at the response stage: they are the only scripts Chrome
  // loads as `Other` (a page's own are `Script`), and only there can the guard run before the worker's first line.
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*', requestStage: 'Request' },
      { urlPattern: '*', resourceType: 'Other', requestStage: 'Response' },
    ],
  });

  // Shared workers: auto-attach pauses each new one on its first line (and reports the running ones). The kit opens a
  // short session of its own on the worker, which Playwright can address, sets the guard, lets the worker run, and
  // drops both sessions. Nothing stays attached: Chrome keeps a shared worker's target when the worker restarts (a
  // reload of its page), and a session left open would hold the restarted worker paused without a new attach event.
  const message = workerMessages(cdp);
  /** Evaluate an expression in a worker through a session of the kit's own, resume it if asked, and detach. */
  const inWorker = async (targetId: string, expression: string, resume: boolean): Promise<void> => {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
    try {
      await message(sessionId, 'Runtime.evaluate', { expression });
      if (resume) await message(sessionId, 'Runtime.runIfWaitingForDebugger', {});
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  // The kit's own attach reports the worker again; a worker being guarded is skipped.
  const guarding = new Map<string, Promise<void>>();
  cdp.on('Target.attachedToTarget', event => {
    const { targetId, type } = event.targetInfo;
    if (type !== 'shared_worker' || guarding.has(targetId)) return;
    const done = inWorker(targetId, guard, event.waitingForDebugger)
      .catch(() => {
        // The worker ended first.
      })
      .finally(async () => {
        await cdp.send('Target.detachFromTarget', { sessionId: event.sessionId }).catch(() => {});
        guarding.delete(targetId);
      });
    guarding.set(targetId, done);
  });
  await cdp.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: 'shared_worker' }],
  });

  return async () => {
    await Promise.all(guarding.values());
    await cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => {});
    await cdp.send('Fetch.disable').catch(() => {});
    const restore = `(${unguardWebSockets.toString()})(${JSON.stringify(ORIGINAL_WEBSOCKET)})`;
    const { targetInfos } = await cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    for (const { targetId, type } of targetInfos) {
      if (type === 'shared_worker') await inWorker(targetId, restore, false).catch(() => {});
    }
    await cdp.detach().catch(() => {});
  };
}

