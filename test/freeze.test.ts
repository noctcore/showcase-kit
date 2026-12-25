import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { capture } from '../src/capture.js';
import type { ShowcaseConfig } from '../src/config/types.js';
import { freezeContextOptions, isBlocked, needsReload, storageEntries } from '../src/freeze.js';
import { FIXTURES, fixtureConfig, freePort, tempDir } from './helpers.js';

/** A host name that is not loopback by name; the browser resolves it to the test server. */
const EXTERNAL = 'cdn.freeze.test';

function isExternal(host: string | undefined): boolean {
  return host?.split(':')[0] === EXTERNAL;
}

describe('isBlocked', () => {
  const local = ['192.168.1.20:5173'];
  it('lets loopback, the target host and non-network schemes through', () => {
    for (const url of [
      'http://localhost:5173/app.js',
      'http://app.localhost/x',
      'http://127.0.0.1:3000/',
      'http://127.4.5.6/',
      'http://[::1]:8080/',
      'ws://localhost:5173/hmr',
      'http://192.168.1.20:5173/api',
      'ws://192.168.1.20:5173/socket',
      'data:image/png;base64,AAAA',
      'blob:http://localhost/1',
      'file:///C:/app/index.html',
      'app://bundle/index.html',
    ]) {
      expect(isBlocked(url, [], local), url).toBe(false);
    }
  });

  it('fails closed: a URL that does not parse is blocked', () => {
    expect(isBlocked('not a url', [], local)).toBe(true);
    expect(isBlocked('http://[::1', ['http://[::1]'], local)).toBe(true);
  });

  it('blocks every other http(s) and ws(s) host, unless an allow entry matches', () => {
    for (const url of [
      'https://fonts.googleapis.com/css2?family=Inter',
      'http://192.168.1.20:5174/',
      'wss://live.example.dev/feed',
      'https://localhost.example.dev/',
      'http://127.0.0.1.example.dev/',
    ]) {
      expect(isBlocked(url, [], local), url).toBe(true);
    }
    const allow = ['https://fonts.gstatic.com/', 'wss://live.example.dev', 'https://cdn.example.com'];
    expect(isBlocked('https://fonts.gstatic.com/s/inter.woff2', allow, local)).toBe(false);
    expect(isBlocked('wss://live.example.dev/feed', allow, local)).toBe(false);
    expect(isBlocked('https://cdn.example.com/a', allow, local)).toBe(false);
    expect(isBlocked('https://cdn.example.com', allow, local)).toBe(false);
  });

  it('matches an allow entry by exact scheme, host and port, never by string prefix', () => {
    const allow = ['https://cdn.example.com', 'wss://live.example.dev'];
    for (const url of [
      'https://cdn.example.com.evil.com/a',
      'https://cdn.example.com@evil.com/a',
      'https://cdn.example.com:x@evil.com/a',
      'wss://live.example.dev.evil.io/',
      'http://cdn.example.com/a',
      'https://cdn.example.com:8443/a',
      'https://user@cdn.example.com/a',
      'ws://live.example.dev/',
    ]) {
      expect(isBlocked(url, allow, local), url).toBe(true);
    }
  });

  it('matches an allow path on a / boundary', () => {
    const allow = ['https://cdn.example.com/assets', 'https://fonts.gstatic.com/s/'];
    expect(isBlocked('https://cdn.example.com/assets', allow, local)).toBe(false);
    expect(isBlocked('https://cdn.example.com/assets/app.css', allow, local)).toBe(false);
    expect(isBlocked('https://cdn.example.com/assets-evil/app.css', allow, local)).toBe(true);
    expect(isBlocked('https://cdn.example.com/other', allow, local)).toBe(true);
    expect(isBlocked('https://fonts.gstatic.com/s/inter.woff2', allow, local)).toBe(false);
    expect(isBlocked('https://fonts.gstatic.com/sx', allow, local)).toBe(true);
  });

  it('never matches a path-scoped entry across an encoded slash, backslash or percent sign, or a ;', () => {
    const allow = ['https://cdn.example.com/ok'];
    for (const url of [
      'https://cdn.example.com/ok/..%2fescaped',
      'https://cdn.example.com/ok/..%2Fescaped',
      'https://cdn.example.com/ok/..%5cescaped',
      'https://cdn.example.com/ok/..%5Cescaped',
      'https://cdn.example.com/ok/..%252fescaped',
      'https://cdn.example.com/ok/%25',
      'https://cdn.example.com/ok/..;/escaped',
    ]) {
      expect(isBlocked(url, allow, local), url).toBe(true);
    }
    expect(isBlocked('https://cdn.example.com/ok/a%20b', allow, local)).toBe(false);
    // An entry for the whole host has no path to escape.
    expect(isBlocked('https://cdn.example.com/x/..%2fy', ['https://cdn.example.com'], local)).toBe(false);
  });
});

describe('freeze helpers', () => {
  it('adds no context option when freeze is unset, so the context is created as before', () => {
    expect(freezeContextOptions(undefined)).toEqual({});
  });

  it('fills {lang} in localStorage values and leaves other braces alone', () => {
    expect(storageEntries({ lang: '{lang}', json: '{"a":"{lang}"}', raw: '{x}' }, 'pl')).toEqual([
      ['lang', 'pl'],
      ['json', '{"a":"pl"}'],
      ['raw', '{x}'],
    ]);
  });

  it('keeps a __proto__ key, which an object literal would drop', () => {
    const entries = JSON.parse('{"__proto__":"kept","b":"{lang}"}') as Record<string, string>;
    expect(storageEntries(entries, 'en')).toEqual([
      ['__proto__', 'kept'],
      ['b', 'en'],
    ]);
  });

  it('reloads a cdp page for the first language only, unless storage changes per language', () => {
    const base = {
      time: undefined,
      timezone: undefined,
      network: undefined,
      userAgent: undefined,
      localStorage: undefined,
      pointer: undefined,
      random: undefined,
      reloadPerShot: false,
    };
    expect(needsReload(base, true)).toBe(false);
    expect(needsReload({ ...base, timezone: 'UTC', userAgent: 'x' }, true)).toBe(false);
    expect(needsReload({ ...base, time: 0 }, true)).toBe(true);
    expect(needsReload({ ...base, time: 0 }, false)).toBe(false);
    expect(needsReload({ ...base, localStorage: {} }, false)).toBe(true);
  });
});

// A 1x1 red PNG for the late image.
const LATE_PNG = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#ff0000' } }).png().toBuffer();

/** Shared by the workers: open a WebSocket and fetch a URL when asked, and answer what happened. */
const PROBE = `
const ext = new URL(location.href).searchParams.get('ext');
const redirect = via => fetch('/redirect?ext=' + encodeURIComponent(ext) + '&via=' + via).catch(() => {});
const probe = async ({ ws, url }) => {
  const socket = ws === undefined ? undefined : await new Promise(resolve => {
    setTimeout(() => resolve('timeout'), 3000);
    try {
      const opened = new WebSocket(ws);
      opened.onopen = () => { resolve('open'); opened.close(); };
      opened.onerror = () => resolve('error');
    } catch (error) {
      resolve('threw ' + error.name);
    }
  });
  const fetched = url === undefined ? undefined : await fetch(url).then(response => 'status ' + response.status, () => 'failed');
  return { socket, fetched };
};
const answer = async event => event.ports[0].postMessage(await probe(event.data));
`;

const DEDICATED_WORKER = `${PROBE}
fetch(ext + '/direct-worker').catch(() => {});
redirect('worker');
new Worker('/nested.js?ext=' + encodeURIComponent(ext));
onmessage = answer;
`;

const NESTED_WORKER = `${PROBE}
fetch(ext + '/direct-nested').catch(() => {});
redirect('nested');
`;

const SHARED_WORKER = `${PROBE}
onconnect = event => {
  fetch(ext + '/direct-shared').catch(() => {});
  redirect('shared');
  event.ports[0].onmessage = answer;
};
`;

/** A frame page that fetches the other host directly and through a redirect, and may start a worker. */
function startedPage(tag: string, worker: boolean, nestFrame = false): string {
  return `<!doctype html><title>${tag}</title><body><script>
const ext = new URLSearchParams(location.search).get('ext');
fetch(ext + '/direct-${tag}').catch(() => {});
fetch('/redirect?ext=' + encodeURIComponent(ext) + '&via=${tag}').catch(() => {});
${worker ? "new Worker('/frame-worker.js?ext=' + encodeURIComponent(ext));" : ''}
${
  nestFrame
    ? `const nested = new URLSearchParams(location.search).get('nested');
if (nested) document.body.append(Object.assign(document.createElement('iframe'), { src: nested + '/nested-frame?ext=' + encodeURIComponent(ext) }));`
    : ''
}
</script></body>`;
}

const FRAME_WORKER = `${PROBE}
fetch(ext + '/direct-frame-worker').catch(() => {});
redirect('frame-worker');
`;

const WORKERS: Record<string, string> = {
  '/worker.js': DEDICATED_WORKER,
  '/nested.js': NESTED_WORKER,
  '/shared.js': SHARED_WORKER,
  '/frame-worker.js': FRAME_WORKER,
};

const PAGES: Record<string, string> = {
  '/frame': startedPage('frame', true, true),
  '/nested-frame': startedPage('nested-frame', false),
  '/popup': startedPage('popup', true),
};

/** What the workers reach on the other host when nothing stops them. */
const WORKER_PATHS = ['/direct-worker', '/redirected-worker', '/direct-nested', '/redirected-nested', '/direct-shared', '/redirected-shared'];

/** What the cross-origin frame and its worker reach on the other host when nothing stops them. */
/** WebSocketStreams the page opens: directly, through `prototype.constructor` and from a fresh frame's realm. */
const STREAM_PATHS = ['/ws-stream', '/ws-stream-ctor', '/ws-stream-frame'];
const STARTED_PATHS = [
  '/direct-frame',
  '/redirected-frame',
  '/direct-frame-worker',
  '/redirected-frame-worker',
  // A frame on a third site inside the cross-origin frame.
  '/direct-nested-frame',
  '/redirected-nested-frame',
];
/** What the popup (`?popup`) reaches on the other host when nothing stops it; its worker shares the frame's script. */
const POPUP_PATHS = ['/direct-popup', '/redirected-popup'];

/**
 * What reached the other host, apart from the popup. Chromium can let a popup's first requests go before the kit's
 * session is in place, a documented freeze.network gap (web apps guide, "What `network` does not cover"), so the
 * popup's requests are not asserted either way: under load the race goes the other way and they get through.
 */
function leaked(hits: Map<string, number>, ignore: string[] = []): string[] {
  return [...hits.keys()].filter(path => !POPUP_PATHS.includes(path) && !ignore.includes(path));
}

interface FreezeServer {
  url: string;
  /** The same server under a host name that is not loopback, for the page's `?ext=`. */
  ext: string;
  /**
   * The page's query: `?ext=` and `&nested=`, the same server on `[::1]`, a third site (loopback, so never blocked)
   * for a frame inside the cross-origin frame.
   */
  query: string;
  /** Requests to the other host since the last reset, by path (and the service worker script). */
  hits: Map<string, number>;
  close(): Promise<void>;
}

async function serveFreezeFixture(): Promise<FreezeServer> {
  const hits = new Map<string, number>();
  const count = (path: string): void => {
    hits.set(path, (hits.get(path) ?? 0) + 1);
  };
  const page = readFileSync(join(FIXTURES, 'freeze.html'));
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page);
      return;
    }
    if (pathname === '/redirect') {
      // Local, so not counted: it sends the browser on to the other host.
      const target = new URL(request.url ?? '/', 'http://127.0.0.1');
      const via = target.searchParams.get('via') ?? '';
      response.writeHead(302, { location: `${target.searchParams.get('ext') ?? ''}/redirected-${via}` }).end();
      return;
    }
    const started = PAGES[pathname];
    if (started !== undefined) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(started);
      return;
    }
    const worker = WORKERS[pathname];
    if (worker !== undefined) {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end(worker);
      return;
    }
    // Only the other host counts, and the service worker script, to see that it was never registered.
    if (isExternal(request.headers.host) || pathname === '/sw.js') count(pathname);
    if (pathname === '/sw.js') {
      const script = "fetch(new URL(location.href).searchParams.get('ext') + '/sw-ping').catch(() => {});";
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end(script);
    } else if (pathname === '/late.png') {
      // Late on purpose: whether it lands before the shutter is up to timing.
      setTimeout(() => response.writeHead(200, { 'content-type': 'image/png' }).end(LATE_PNG), 150);
    } else {
      // Readable from any origin, so a worker's cross-origin fetch to loopback can succeed.
      response.writeHead(200, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }).end('ok');
    }
  });
  server.on('upgrade', (request, socket: Socket) => {
    if (isExternal(request.headers.host)) count(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
    // A real handshake, so a WebSocket that is let through opens.
    const accept = createHash('sha1')
      .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    setTimeout(() => socket.destroy(), 500);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // A browser closing mid-socket resets the connection; that is the end of the socket, not a test failure.
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  // The same pages on [::1], another site than both 127.0.0.1 and localhost.
  const nested: Server = createServer((request, response) => server.emit('request', request, response));
  nested.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>(done => nested.listen(0, '::1', done));
  const nestedPort = (nested.address() as AddressInfo).port;
  const ext = `http://${EXTERNAL}:${String(port)}`;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    ext,
    query: `?ext=${encodeURIComponent(ext)}&nested=${encodeURIComponent(`http://[::1]:${String(nestedPort)}`)}`,
    hits,
    close: () =>
      new Promise<void>(done => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        nested.closeAllConnections();
        nested.close(() => server.close(() => done()));
      }),
  };
}

const FROZEN = {
  time: '2026-10-23T18:40:00Z',
  timezone: 'Asia/Tokyo',
  network: 'local-only',
  userAgent: 'FreezeTest/1.0 (Windows NT 10.0; Win64; x64)',
  // A computed key, so it is an own property and not the object's prototype.
  localStorage: { 'fixture.lang': 'lang-{lang}', ['__proto__']: 'kept' },
  random: 7,
} as const;

const BROWSER = { args: [`--host-resolver-rules=MAP ${EXTERNAL} 127.0.0.1`] };

/**
 * The two builds the freeze tests run on. The headless shell, Playwright's default, runs a cross-origin frame in the
 * page's process; full Chromium (like Chrome, Edge and Electron) isolates it in a process and target of its own, which
 * the kit has to hold separately. Only full Chromium opens the popup: the headless shell can hang on it (#45).
 */
const BUILDS = [
  { build: 'headless shell', browser: BROWSER, popup: false },
  { build: 'full Chromium', browser: { ...BROWSER, channel: 'chromium' }, popup: true },
];

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function pixelAt(path: string, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  const offset = (y * info.width + x) * info.channels;
  return [...data.subarray(offset, offset + 3)];
}

/** What the page showed when `setup` ran: the proof that freeze applied before it. */
async function pageText(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() =>
    Object.fromEntries(
      ['now', 'ago', 'id', 'zone', 'agent', 'stored'].map(id => [id, document.getElementById(id)?.textContent ?? '']),
    ),
  );
}

interface ProbeRequest {
  ws?: string;
  url?: string;
}

interface ProbeResult {
  socket?: string;
  fetched?: string;
}

type WorkerKind = 'dedicated' | 'shared';

/** Ask one of the page's workers to open a WebSocket and fetch a URL. */
async function probe(page: Page, worker: WorkerKind, request: ProbeRequest): Promise<ProbeResult> {
  return within(
    `probe ${worker} ${JSON.stringify(request)}`,
    page.evaluate(
      async ([name, asked]) =>
        (window as unknown as { probe: Record<WorkerKind, (r: ProbeRequest) => Promise<ProbeResult>> }).probe[name](asked),
      [worker, request] as const,
    ),
  );
}

/** `promise`, or a failure naming `step` after 15 s, so a stuck page fails the test at the step instead of timing it out. */
async function within<T>(step: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${step} did not finish within 15 s`)), 15_000);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A fetch from the page itself. */
async function pageFetch(page: Page | Frame, url: string): Promise<string> {
  return within(
    `fetch ${url} from ${page.url()}`,
    page.evaluate(
      async target =>
        fetch(target).then(
          response => `status ${String(response.status)}`,
          () => 'failed',
        ),
      url,
    ),
  );
}

/** freeze.network leaves the workers' local network alone: WebSockets to their own origin and loopback, loopback fetches. */
async function expectLocalNetwork(page: Page, server: FreezeServer): Promise<void> {
  const { port } = new URL(server.url);
  for (const worker of ['dedicated', 'shared'] as const) {
    expect(await probe(page, worker, { ws: `ws://127.0.0.1:${port}/ws-same`, url: `http://localhost:${port}/loopback` }), worker).toEqual({
      socket: 'open',
      fetched: 'status 200',
    });
    expect(await probe(page, worker, { ws: `ws://localhost:${port}/ws-loopback` }), worker).toEqual({ socket: 'open' });
  }
}

/** Workers started under freeze.network cannot reach the other host. */
async function expectWorkersBlocked(page: Page, server: FreezeServer): Promise<void> {
  for (const worker of ['dedicated', 'shared'] as const) {
    expect(await probe(page, worker, { url: `${server.ext}/probe-${worker}` }), worker).toEqual({ fetched: 'failed' });
  }
}

describe.each(BUILDS)('freeze, url mode ($build)', ({ browser, popup }) => {
  let server: FreezeServer;
  beforeAll(async () => {
    server = await serveFreezeFixture();
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    server.hits.clear();
  });

  function config(overrides: Partial<ShowcaseConfig>) {
    return fixtureConfig(tempDir(), {
      target: { mode: 'url', url: `${server.url}${server.query}${popup ? '&popup' : ''}` },
      browser,
      shots: [{ id: 'page', delayMs: 300 }],
      ...overrides,
    });
  }

  it('without freeze, two runs differ and the page reaches the other host', async () => {
    const first = sha((await capture(config({}))).files[0]!.path);
    const second = sha((await capture(config({}))).files[0]!.path);
    expect(second).not.toBe(first);
    expect(server.hits.get('/late.png')).toBeGreaterThan(0);
    expect(server.hits.get('/ws')).toBeGreaterThan(0);
    expect(server.hits.get('/font.woff2')).toBeGreaterThan(0);
    expect(server.hits.get('/redirected-fetch')).toBeGreaterThan(0);
    expect(server.hits.get('/redirected-image')).toBeGreaterThan(0);
    for (const path of [...WORKER_PATHS, ...STARTED_PATHS, ...STREAM_PATHS, ...(popup ? POPUP_PATHS : [])]) {
      expect(server.hits.get(path), path).toBeGreaterThan(0);
    }
  });

  it('with freeze, two runs give identical PNGs and nothing reaches the other host', async () => {
    const seen: Record<string, string>[] = [];
    const protos: (string | null)[] = [];
    const frozen = config({
      freeze: FROZEN,
      langs: ['en', 'pl'],
      setup: async ({ page }) => {
        seen.push(await pageText(page));
        protos.push(await page.evaluate(() => localStorage.getItem('__proto__')));
      },
    });
    const first = (await capture(frozen)).files.map(file => sha(file.path));
    const second = (await capture(frozen)).files.map(file => sha(file.path));
    expect(second).toEqual(first);
    // Only the stored language differs between the two languages.
    expect(new Set(first).size).toBe(2);
    expect(leaked(server.hits, ['/sw.js'])).toEqual([]);
    // Service workers are blocked outright, so their own requests cannot slip past the routes.
    expect(server.hits.get('/sw.js')).toBeUndefined();

    expect(seen[0]).toStrictEqual({
      now: 'now 2026-10-23T18:40:00.000Z',
      ago: `published ${String(Date.UTC(2026, 9, 23, 18, 40) - Date.UTC(2026, 0, 1))} ms ago`,
      id: expect.stringMatching(/^id [a-z0-9]+$/),
      zone: expect.stringMatching(/^zone Asia\/Tokyo Sat Oct 24 2026 03:40:00 GMT\+0900/),
      agent: 'agent FreezeTest/1.0 (Windows NT 10.0; Win64; x64)',
      stored: 'stored lang-en',
    });
    expect(seen[1]).toMatchObject({ stored: 'stored lang-pl', id: seen[0]!.id });
    expect(protos[0]).toBe('kept');
  });

  it('with freeze, workers keep their local network and cannot reach the other host', async () => {
    let checked = false;
    await capture(
      config({
        freeze: { network: 'local-only' },
        setup: async ({ page }) => {
          await expectLocalNetwork(page, server);
          await expectWorkersBlocked(page, server);
          checked = true;
        },
      }),
    );
    expect(checked).toBe(true);
    expect(leaked(server.hits)).toEqual([]);
  });

  it('parks the pointer and reloads before every shot when asked', async () => {
    const marks: unknown[] = [];
    const nav = async (page: Page): Promise<void> => {
      marks.push(await page.evaluate(() => (window as { mark?: number }).mark));
      await page.evaluate(() => {
        (window as { mark?: number }).mark = 1;
      });
    };
    const shots = [
      { id: 'one', nav },
      { id: 'two', nav },
    ];
    const parked = await capture(config({ shots, freeze: { pointer: 'parked', reloadPerShot: true } }));
    expect(marks).toEqual([undefined, undefined]);
    // The bottom right corner turns red under the pointer (640x400 at 2x).
    expect(await pixelAt(parked.files[1]!.path, 1270, 790)).toEqual([255, 0, 0]);

    marks.length = 0;
    const plain = await capture(config({ shots }));
    expect(marks).toEqual([undefined, 1]);
    expect(await pixelAt(plain.files[1]!.path, 1270, 790)).not.toEqual([255, 0, 0]);
  });
});

/**
 * One retry, on full Chromium only, for the stuck route setup of issue 72. After a reload, Chromium 158 (Playwright
 * 1.65) sometimes keeps the DevTools target of the previous document's worker. That target does not answer
 * `Network.setCacheDisabled`, which Playwright's `page.route` sends to every worker and waits for. The race is in the
 * browser, so the retry is not limited to CI.
 *
 * The kit's message alone does not prove the cause, since the same bound covers the whole route setup. So the retry goes
 * on only if the browser still lists such a stale worker (`staleWorkers`), and fails the test if not. What it can still
 * hide: a setup that hangs for another reason while a stale worker happens to be there too, or a change in the kit that
 * makes the stale worker more frequent (`retry x1` in the test output shows each time it was used).
 *
 * It can go once no Playwright version that CI runs, the peer floor included, ships an affected Chromium.
 */
const STUCK_ROUTE = /setting up the freeze routes and scripts did not finish within/;
const STUCK_ROUTE_RETRY = { count: 1, condition: STUCK_ROUTE };

/**
 * The worker URLs the browser lists more than once under the same parent. The fixture starts each worker once per
 * document, so the extra one outlived its document.
 */
async function staleWorkers(browser: Browser): Promise<string[]> {
  const session = await browser.newBrowserCDPSession();
  const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'worker' }] });
  await session.detach();
  return targetInfos
    .filter((info, index) => targetInfos.findIndex(({ url, parentId }) => url === info.url && parentId === info.parentId) !== index)
    .map(info => info.url);
}

describe.each(BUILDS)('freeze, cdp mode ($build)', ({ browser: build }) => {
  const retry = 'channel' in build ? STUCK_ROUTE_RETRY : 0;
  let server: FreezeServer;
  let browser: Browser;
  let cdpUrl: string;
  let app: Page;
  /** Another window of the app, open before the kit attaches, with its own shared worker. */
  let other: Page;
  let pageUrl: string;

  async function startApp(): Promise<void> {
    server.hits.clear();
    const port = await freePort();
    cdpUrl = `http://127.0.0.1:${String(port)}`;
    // Stands in for an Electron app the kit attaches to, already running before the capture.
    browser = await chromium.launch({ ...build, args: [`--remote-debugging-port=${String(port)}`, ...build.args] });
    app = await browser.newPage({ viewport: { width: 900, height: 700 } });
    pageUrl = `${server.url}${server.query}`;
    await app.goto(pageUrl);
    // Let the page's own first load finish reaching the other host before the test counts requests.
    await app.locator('#late[src]').waitFor({ state: 'attached' });
    await app.waitForFunction(() => (document.getElementById('late') as HTMLImageElement).complete);
    other = await browser.newPage();
    // Not on 127.0.0.1, so the kit's pageMatch picks `app`.
    await other.goto(`${pageUrl.replace('127.0.0.1', 'localhost')}&win=other`);
    await other.locator('#late[src]').waitFor({ state: 'attached' });
    await other.waitForFunction(() => (document.getElementById('late') as HTMLImageElement).complete);
    await vi.waitFor(() => {
      for (const path of WORKER_PATHS) expect(server.hits.get(path), path).toBeGreaterThan(1);
    });
  }

  beforeAll(async () => {
    server = await serveFreezeFixture();
    await startApp();
  });
  // Before a retry: check that it is issue 72, then start a new browser. The stale worker target outlives a reload of the
  // app, so on the same browser the retry would hang again.
  beforeEach(async ({ task }) => {
    if (!task.result?.retryCount) return;
    if ((await within('listing the worker targets', staleWorkers(browser))).length === 0) {
      throw new Error('The freeze route setup was stuck without a stale worker target, so it is not issue 72. Not retried.');
    }
    await browser.close();
    await startApp();
  });
  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  /**
   * After a capture the kit has let go of the app, with no reload: no session of its own on the shared workers, and
   * nothing intercepts any more, so both windows, their workers and the shared workers' WebSockets reach the other host.
   */
  async function expectReleased(): Promise<void> {
    const session = await browser.newBrowserCDPSession();
    const { targetInfos } = await session.send('Target.getTargets');
    await session.detach();
    const shared = targetInfos.filter(info => info.type === 'shared_worker');
    expect(shared.length).toBeGreaterThan(1);
    for (const info of shared) expect(info.attached, info.url).toBe(false);
    // The cross-origin frame (out of process on full Chromium) and the frame inside it reach the other host again too.
    for (const path of ['/frame?', '/nested-frame?']) {
      const frame = app.frames().find(candidate => candidate.url().includes(path));
      expect(frame, path).toBeDefined();
      expect(await pageFetch(frame!, `${server.ext}/after${path.slice(0, -1)}`), path).toBe('status 200');
    }
    for (const page of [app, other]) {
      expect(await pageFetch(page, `${server.ext}/after-page`)).toBe('status 200');
      expect(await probe(page, 'dedicated', { url: `${server.ext}/after-dedicated` })).toEqual({ fetched: 'status 200' });
      expect(await probe(page, 'shared', { ws: `${server.ext.replace(/^http/, 'ws')}/after-ws`, url: `${server.ext}/after-shared` })).toEqual({
        socket: 'open',
        fetched: 'status 200',
      });
    }
    await expectLocalNetwork(app, server);
  }

  it('freezes the running page after a reload, gives identical PNGs, and blocks the other host', { retry }, async () => {
    const seen: Record<string, string>[] = [];
    const frozen = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl, pageMatch: '127.0.0.1' },
      shots: [{ id: 'page', delayMs: 300 }],
      freeze: FROZEN,
      setup: async ({ page }) => {
        seen.push(await pageText(page));
        await expectLocalNetwork(page, server);
        await expectWorkersBlocked(page, server);
      },
    });
    server.hits.clear();
    const first = sha((await capture(frozen)).files[0]!.path);
    const second = sha((await capture(frozen)).files[0]!.path);
    expect(second).toBe(first);
    expect(server.hits.get('/late.png')).toBeUndefined();
    expect(server.hits.get('/font.woff2')).toBeUndefined();
    expect(server.hits.get('/ws')).toBeUndefined();
    expect(server.hits.get('/redirected-fetch')).toBeUndefined();
    expect(server.hits.get('/redirected-image')).toBeUndefined();
    // The reload starts the page's workers again, under freeze.network. (The service worker script is local; the kit
    // does not turn service workers off in a running app.)
    for (const path of WORKER_PATHS) expect(server.hits.get(path), path).toBeUndefined();
    expect([...server.hits.keys()].filter(path => path !== '/sw.js')).toEqual([]);
    expect(seen[0]).toMatchObject({
      now: 'now 2026-10-23T18:40:00.000Z',
      agent: 'agent FreezeTest/1.0 (Windows NT 10.0; Win64; x64)',
      stored: 'stored lang-en',
    });
    expect(seen[0]?.zone).toMatch(/^zone Asia\/Tokyo /);

    await expectReleased();

    // Once the kit has disconnected, a reload of the app is back to its own clock, zone, agent and network.
    server.hits.clear();
    await app.reload();
    const after = await pageText(app);
    expect(after.zone).not.toMatch(/^zone Asia\/Tokyo /);
    expect(after.agent).not.toContain('FreezeTest');
    expect(after.now).not.toBe('now 2026-10-23T18:40:00.000Z');
    await app.locator('#late[src]').waitFor({ state: 'attached' });
    await app.waitForFunction(() => (document.getElementById('late') as HTMLImageElement).complete);
    expect(server.hits.get('/late.png')).toBe(1);
    // And the reloaded page's workers reach it too.
    await vi.waitFor(() => {
      for (const path of WORKER_PATHS) expect(server.hits.get(path), path).toBeGreaterThan(0);
    });
  });

  it('lets go of the app when setup throws', { retry }, async () => {
    // Where the test was if it times out (issue 66): before `setup` the kit holds, reloads and waits for the app;
    // after it, a teardown step that runs long names itself in a warning, and the release checks are bounded.
    let phase = 'attaching, holding and reloading (before setup)';
    onTestFailed(() => {
      console.error(`lets go of the app when setup throws: failed while ${phase}`);
    });
    const failing = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl, pageMatch: '127.0.0.1' },
      shots: [{ id: 'page' }],
      freeze: { network: 'local-only' },
      setup: async () => {
        phase = 'letting go of the app (setup threw)';
        throw new Error('setup failed on purpose');
      },
    });
    const error: unknown = await capture(failing).then(() => undefined, (reason: unknown) => reason);
    // Thrown as it is: a failed `toThrow` shortens the message it got, and the retry condition would not match it.
    if (error instanceof Error && STUCK_ROUTE.test(error.message)) throw error;
    expect(error).toMatchObject({ message: expect.stringMatching(/setup failed on purpose/) });
    phase = 'checking that the app was let go';
    await expectReleased();
  });
});
