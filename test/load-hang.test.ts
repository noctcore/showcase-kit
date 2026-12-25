import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { chromium, errors } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capture } from '../src/capture.js';
import type { ShowcaseConfig, WebConfig } from '../src/config/types.js';
import { ShowcaseError } from '../src/errors.js';
import { siteOf, waitForLoad } from '../src/load.js';
import { fixtureConfig, freePort, tempDir } from './helpers.js';

// A page that never fires `load` because a cross-origin frame never finishes, while it opens a popup: the shape of the
// Chromium headless shell hang (#45). The hang itself is a race in Chromium, so the frame here never finishes on
// purpose (its server sends the start of the page and holds the rest), which makes the timeout certain on any build.
// With `?done` the popup opens only once the frame has loaded: opened while it loads, the real hang can keep even a
// frame that would finish from ever doing so.

interface HangServer {
  /**
   * The page: `?popup` opens the popup, `?done` loads a frame that finishes (the popup then waits for it), `?slow`
   * adds an image that never does.
   */
  url: string;
  /** The path of every request so far. */
  requests: string[];
  close(): Promise<void>;
}

async function serveHang(): Promise<HangServer> {
  const held = new Set<ServerResponse>();
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push(pathname);
    const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    if (pathname === '/') {
      // localhost is another site than 127.0.0.1, so the frame and the popup are cross-origin.
      response.writeHead(200, html).end(`<!doctype html><body><script>
const port = location.port;
const frame = document.createElement('iframe');
const query = new URLSearchParams(location.search);
frame.src = 'http://localhost:' + port + (query.has('done') ? '/done' : '/frame');
const popup = () => window.open('http://localhost:' + port + '/popup', 'hang-popup');
if (query.has('popup') && query.has('done')) frame.addEventListener('load', popup);
document.body.append(frame);
if (query.has('popup') && !query.has('done')) popup();
if (query.has('slow')) document.body.append(Object.assign(new Image(), { src: '/slow.png' }));
</script></body>`);
    } else if (pathname === '/frame') {
      response.writeHead(200, html).write('<!doctype html><p>frame');
      held.add(response);
    } else if (pathname === '/slow.png') {
      // A same-origin image that never finishes: the page is only slow, and the frame is done.
      response.writeHead(200, { 'content-type': 'image/png' }).write(Buffer.alloc(8));
      held.add(response);
    } else {
      response.writeHead(200, html).end('<!doctype html><p>popup</p>');
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    requests,
    close: () =>
      new Promise<void>(done => {
        for (const response of held) response.destroy();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

describe('a page that never fires load', () => {
  let server: HangServer;
  beforeAll(async () => {
    server = await serveHang();
  });
  afterAll(async () => {
    await server.close();
  });

  function config(url: string, overrides: Partial<ShowcaseConfig> = {}) {
    return fixtureConfig(tempDir(), {
      target: { mode: 'url', url },
      ready: undefined,
      timeouts: { readyMs: 2_000 },
      shots: [{ id: 'page' }],
      ...overrides,
    });
  }

  it('names the Chromium cause when it opened a popup while a cross-origin frame was loading', async () => {
    const error = await capture(config(`${server.url}?popup=1`)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShowcaseError);
    const message = (error as Error).message;
    expect(message).toMatch(/never fired load within 2000ms/);
    expect(message).toContain(`opened a popup (http://localhost:${new URL(server.url).port}/popup)`);
    expect(message).toContain(`cross-site frame http://localhost:${new URL(server.url).port}/frame was still loading`);
    // The original timeout stays reachable for API callers, with Playwright's call log.
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).name).toBe('TimeoutError');
    expect(message).toContain('https://issues.chromium.org/issues/581925564');
    expect(message).toContain('https://github.com/microsoft/playwright/issues/43629');
    // The kit launched the default headless shell, so it names the build that does not hang.
    expect(message).toContain("browser: { channel: 'chromium' }");
    expect(message).toContain('timeouts.readyMs');
    // The workaround that skips the wait for load.
    expect(message).toContain("target.waitUntil: 'domcontentloaded'");
  });

  it('describes what it saw without blaming the headless shell when the config picked another build', async () => {
    const error = await capture(config(`${server.url}?popup=1`, { browser: { channel: 'chromium' } })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShowcaseError);
    const message = (error as Error).message;
    expect(message).toContain('opened a popup');
    expect(message).toContain('was still loading');
    expect(message).not.toContain('headless shell');
    expect(message).not.toContain('581925564');
    expect(message).not.toContain("channel: 'chromium' }");
  });

  it('leaves a plain timeout alone when a popup opened but the cross-site frame finished', async () => {
    server.requests.length = 0;
    // Longer than the others: the page, the frame and then the popup have to load one after another before the timeout.
    const error = await capture(config(`${server.url}?popup&done&slow`, { timeouts: { readyMs: 5_000 } })).catch((caught: unknown) => caught);
    // Without a popup this would pass for the reason the next test covers.
    expect(server.requests).toContain('/popup');
    expect(error).not.toBeInstanceOf(ShowcaseError);
    expect((error as Error).name).toBe('TimeoutError');
  });

  it('leaves a plain timeout alone when no popup opened', async () => {
    const error = await capture(config(server.url)).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(ShowcaseError);
    expect((error as Error).name).toBe('TimeoutError');
  });
});

describe('target.waitUntil on a page that never fires load', () => {
  let server: HangServer;
  beforeAll(async () => {
    server = await serveHang();
  });
  afterAll(async () => {
    await server.close();
  });

  // `?slow` adds a same-origin image that never finishes, so `load` never fires while the document is parsed.
  function config(waitUntil: 'load' | 'domcontentloaded' | 'commit' | undefined, extra: Partial<WebConfig> = {}) {
    return fixtureConfig(tempDir(), {
      target: { mode: 'url', url: `${server.url}?done&slow`, ...(waitUntil === undefined ? {} : { waitUntil }) },
      ready: undefined,
      timeouts: { readyMs: 2_000, shotMs: 2_000 },
      shots: [{ id: 'page' }],
      ...extra,
    });
  }

  it('times out with the default load wait', async () => {
    const error = await capture(config(undefined)).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe('TimeoutError');
  });

  it('times out with waitUntil: load', async () => {
    const error = await capture(config('load')).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe('TimeoutError');
  });

  it.each(['domcontentloaded', 'commit'] as const)('captures with waitUntil: %s', async waitUntil => {
    // networkIdleMs 0: the held image keeps the network busy, and that wait is a separate, bounded one.
    const { files } = await capture(config(waitUntil, { timeouts: { readyMs: 2_000, shotMs: 2_000, networkIdleMs: 0 } }));
    expect(files).toHaveLength(1);
    // The same size as a Playwright screenshot: the viewport at device pixels.
    const meta = await sharp(files[0]?.path ?? '').metadata();
    expect([meta.width, meta.height]).toEqual([1280, 800]);
  });

  it('applies to a shot goto and to reloadPerShot', async () => {
    const result = await capture(
      config('domcontentloaded', {
        timeouts: { readyMs: 2_000, shotMs: 2_000, networkIdleMs: 0 },
        freeze: { reloadPerShot: true },
        shots: [{ id: 'a' }, { id: 'b', nav: { goto: '/?done&slow&b' } }],
      }),
    );
    expect(result.files.map(file => file.id)).toEqual(['a', 'b']);
  });
});

describe('target.waitUntil in cdp mode', () => {
  let server: HangServer;
  beforeAll(async () => {
    server = await serveHang();
  });
  afterAll(async () => {
    await server.close();
  });

  // The kit reloads the attached page for `freeze`; the page never fires load, so only a reload that does not wait for
  // it gets through.
  async function captureCdp(waitUntil: 'load' | 'domcontentloaded'): Promise<unknown> {
    const port = await freePort();
    const browser = await chromium.launch({ args: [`--remote-debugging-port=${String(port)}`] });
    try {
      const page = await browser.newPage();
      await page.goto(`${server.url}?done&slow`, { waitUntil: 'domcontentloaded' });
      const config = fixtureConfig(tempDir(), {
        target: { mode: 'cdp', cdpUrl: `http://127.0.0.1:${String(port)}`, waitUntil },
        ready: undefined,
        freeze: { random: 1 },
        timeouts: { readyMs: 2_000, shotMs: 2_000, networkIdleMs: 0 },
        shots: [{ id: 'page' }],
      });
      return await capture(config).catch((caught: unknown) => caught);
    } finally {
      await browser.close();
    }
  }

  it('times out on the freeze reload with load', async () => {
    expect(((await captureCdp('load')) as Error).name).toBe('TimeoutError');
  });

  it('captures with domcontentloaded', async () => {
    const result = (await captureCdp('domcontentloaded')) as { files?: unknown[] };
    expect(result.files).toHaveLength(1);
  });
});

describe('the load hang wording follows the event waited for', () => {
  let server: HangServer;
  beforeAll(async () => {
    server = await serveHang();
  });
  afterAll(async () => {
    await server.close();
  });

  // The hang page (popup open, cross-site frame never finishing) with a wait that times out after `commit`.
  async function timeoutOn(waitUntil: 'load' | 'domcontentloaded' | 'commit'): Promise<unknown> {
    const config = fixtureConfig(tempDir(), { target: { mode: 'url', url: server.url, waitUntil }, ready: undefined });
    if (config.target.mode === 'tty' || config.target.mode === 'image') throw new Error('unexpected mode');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      return await waitForLoad(page, config as never, 1_000, async () => {
        await page.goto(`${server.url}?popup=1`, { waitUntil: 'commit' });
        await new Promise(resolve => setTimeout(resolve, 1_500));
        throw new errors.TimeoutError('waiting');
      }).catch((caught: unknown) => caught);
    } finally {
      await browser.close();
    }
  }

  it('names the hang and the waitUntil workaround on a load wait', async () => {
    const error = await timeoutOn('load');
    expect(error).toBeInstanceOf(ShowcaseError);
    expect((error as Error).message).toContain('never fired load');
    expect((error as Error).message).toContain("target.waitUntil: 'domcontentloaded'");
  });

  it.each(['domcontentloaded', 'commit'] as const)('leaves the timeout alone on a %s wait', async waitUntil => {
    const error = await timeoutOn(waitUntil);
    expect(error).not.toBeInstanceOf(ShowcaseError);
    expect((error as Error).name).toBe('TimeoutError');
  });
});

describe('siteOf', () => {
  it('compares scheme and registrable domain, not origins', () => {
    expect(siteOf('https://app.example.com/a')).toBe(siteOf('https://cdn.example.com:8443/b'));
    expect(siteOf('https://example.com/')).not.toBe(siteOf('http://example.com/'));
    expect(siteOf('http://127.0.0.1:3000/')).not.toBe(siteOf('http://localhost:3000/'));
    expect(siteOf('http://127.0.0.1:3000/')).toBe('http://127.0.0.1');
    expect(siteOf('http://[::1]:8080/')).toBe('http://[::1]');
    expect(siteOf('about:blank')).toBeUndefined();
    expect(siteOf('data:text/html,x')).toBeUndefined();
  });
});
