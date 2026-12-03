import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { capture, teardown, TEARDOWN_MS } from '../src/capture.js';
import type { ShowcaseConfig } from '../src/config/types.js';
import { fixtureConfig, freePort, tempDir } from './helpers.js';

// A target that freeze.network could not hold is still resumed (the app must not hang), but it then runs with the
// network open. The kit names it in a warning and the capture fails instead of keeping images the leak may show. The
// failure is injected under the kit's own DevTools connection: `Fetch.enable` on the chosen kind of target answers with
// an error, as a command timeout or a target that went away would.

type Kind = 'page' | 'popup' | 'frame' | 'shared worker';

/** Which kind of target fails, and after how long its `Fetch.enable` answers (0: at once). */
const inject = vi.hoisted(() => ({ fail: undefined as Kind | undefined, failed: [] as Kind[], delayMs: 0 }));

/** The kind of target an attach event names, as the kit reports it. */
function kindOf(info: { type: string; openerId?: string }): Kind | undefined {
  if (info.type === 'iframe') return 'frame';
  if (info.type === 'page') return info.openerId === undefined ? 'page' : 'popup';
  if (info.type === 'shared_worker') return 'shared worker';
  return undefined;
}

/** The kit's DevTools socket (Playwright brings its own WebSocket and is not touched). */
class FailingSocket extends WebSocket {
  private readonly kinds = new Map<string, Kind | undefined>();

  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    super.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as { method?: string; params?: Record<string, unknown> };
      if (message.method !== 'Target.attachedToTarget') return;
      const { sessionId, targetInfo } = message.params as { sessionId: string; targetInfo: { type: string; openerId?: string } };
      this.kinds.set(sessionId, kindOf(targetInfo));
    });
  }

  override send(data: string): void {
    const command = JSON.parse(data) as { id: number; method: string; sessionId?: string };
    const kind = command.sessionId === undefined ? undefined : this.kinds.get(command.sessionId);
    if (command.method === 'Fetch.enable' && kind !== undefined && kind === inject.fail) {
      inject.failed.push(kind);
      const reply = JSON.stringify({ id: command.id, error: { message: 'injected failure' } });
      setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: reply })), inject.delayMs);
      return;
    }
    super.send(data);
  }
}

/**
 * The page opens a cross-site frame (its own target on full Chromium): at once, or with `?late` only after `load`, so
 * the capture goes on while the frame's hold is still in flight. `?popup` also opens a popup on that site, `?shared`
 * starts a shared worker, `?vanish` removes the frame once it has loaded.
 */
const PAGE = `<!doctype html><title>hold</title><body style="background:#123"><script>
const other = 'http://localhost:' + location.port;
const query = new URLSearchParams(location.search);
const frame = () => {
  const element = Object.assign(document.createElement('iframe'), { src: other + '/frame' });
  // With ?vanish the frame is removed as soon as it has loaded: it ran, then went away.
  if (query.has('vanish')) element.addEventListener('load', () => element.remove());
  document.body.append(element);
};
if (query.has('late')) addEventListener('load', () => setTimeout(frame, 0));
else frame();
if (query.has('popup')) window.open(other + '/popup');
if (query.has('shared')) new SharedWorker('/shared.js');
</script></body>`;

async function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (pathname === '/shared.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }).end('onconnect = () => {};');
      return;
    }
    const body = pathname === '/' ? PAGE : `<!doctype html><title>${pathname}</title><body>${pathname}</body>`;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** Full Chromium, where a cross-site frame is a target of its own. */
const FULL = { channel: 'chromium' };

describe('freeze.network reports a target it could not hold', () => {
  let server: Awaited<ReturnType<typeof serve>>;
  let warn: MockInstance<typeof console.warn>;
  beforeAll(async () => {
    server = await serve();
    vi.stubGlobal('WebSocket', FailingSocket);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await server.close();
  });
  beforeEach(() => {
    inject.fail = undefined;
    inject.failed.length = 0;
    inject.delayMs = 0;
    warn = vi.spyOn(console, 'warn');
  });
  afterEach(() => {
    warn.mockRestore();
  });

  function urlConfig(popup: boolean | string): ShowcaseConfig & { root: string } {
    const query = typeof popup === 'string' ? popup : popup ? '?popup' : '';
    const root = tempDir();
    return {
      root,
      name: 'Hold',
      ready: undefined,
      target: { mode: 'url', url: `${server.url}${query}` },
      browser: FULL,
      viewport: { width: 320, height: 200 },
      shots: [{ id: 'page', delayMs: 300 }],
      freeze: { network: 'local-only' },
    };
  }

  function resolved(config: ShowcaseConfig & { root: string }) {
    const { root, ...input } = config;
    return fixtureConfig(root, input);
  }

  function warned(): string {
    return warn.mock.calls.map(call => String(call[0])).join('\n');
  }

  it('captures as before when every target is held', async () => {
    const { files } = await capture(resolved(urlConfig(true)));
    expect(files).toHaveLength(1);
    expect(warned()).not.toContain('could not hold');
  });

  it('fails the capture when a frame could not be held, naming its URL, and keeps no image', async () => {
    inject.fail = 'frame';
    const config = resolved(urlConfig(false));
    await expect(capture(config)).rejects.toThrow(/freeze\.network could not hold the frame http:\/\/localhost:\d+\/frame \(Fetch\.enable: injected failure\)/);
    expect(inject.failed).toEqual(['frame']);
    expect(warned()).toMatch(/could not hold the frame http:\/\/localhost:\d+\/frame .*runs with the network open/);
    expect(existsSync(`${config.root}/showcase-out/raw/en/page.png`)).toBe(false);
  });

  it('fails the capture when a popup could not be held, naming its URL', async () => {
    inject.fail = 'popup';
    await expect(capture(resolved(urlConfig(true)))).rejects.toThrow(/freeze\.network could not hold the popup http:\/\/localhost:\d+\/popup/);
    expect(warned()).toMatch(/could not hold the popup http:\/\/localhost:\d+\/popup/);
  });

  it('fails the capture when a shared worker could not be held, naming its URL', async () => {
    inject.fail = 'shared worker';
    await expect(capture(resolved(urlConfig('?shared')))).rejects.toThrow(/freeze\.network could not hold the shared worker http:\/\/127\.0\.0\.1:\d+\/shared\.js/);
    expect(inject.failed).toEqual(['shared worker']);
  });

  it('fails the capture when a frame that could not be held ran and then went away', async () => {
    // The frame's hold fails, the kit resumes it so the app does not hang, the frame loads (with the network open) and
    // is removed. It ran, so it is reported, named by its last known URL or its target id.
    inject.fail = 'frame';
    const config = resolved(urlConfig('?vanish'));
    await expect(capture(config)).rejects.toThrow(/freeze\.network could not hold the frame (http:\/\/localhost:\d+\/frame|\(target [0-9A-F]+\)) \(Fetch\.enable: injected failure\)/);
    expect(inject.failed).toEqual(['frame']);
    expect(existsSync(`${config.root}/showcase-out/raw/en/page.png`)).toBe(false);
  });

  it('fails the capture when a hold fails after the last shot, and removes the image', async () => {
    // The frame starts after `load` and its hold answers with the failure only after the shot was taken: the last
    // check, after every hold still in flight, still catches it.
    inject.fail = 'frame';
    inject.delayMs = 4_000;
    const config = resolved({ ...urlConfig('?late'), timeouts: { networkIdleMs: 0 } });
    await expect(capture(config)).rejects.toThrow(/freeze\.network could not hold the frame http:\/\/localhost:\d+\/frame \(Fetch\.enable: injected failure\), so/);
    expect(existsSync(`${config.root}/showcase-out/raw/en/page.png`)).toBe(false);
  });

  it('fails the capture when the page could not be held, before it loads anything', async () => {
    inject.fail = 'page';
    await expect(capture(resolved(urlConfig(false)))).rejects.toThrow(/freeze\.network could not hold page \S+ \(Fetch\.enable: injected failure\)/);
  });

  describe('cdp mode', () => {
    let browser: Browser;
    let app: Page;
    let cdpUrl: string;
    beforeAll(async () => {
      const port = await freePort();
      cdpUrl = `http://127.0.0.1:${String(port)}`;
      browser = await chromium.launch({ ...FULL, args: [`--remote-debugging-port=${String(port)}`] });
      app = await browser.newPage();
      await app.goto(server.url);
    });
    afterAll(async () => {
      await browser.close();
    });

    it('fails the capture when a frame of the running app could not be held, and leaves the app running', async () => {
      inject.fail = 'frame';
      const config = fixtureConfig(tempDir(), {
        target: { mode: 'cdp', cdpUrl, pageMatch: '127.0.0.1' },
        ready: undefined,
        viewport: { width: 320, height: 200 },
        shots: [{ id: 'page', delayMs: 300 }],
        freeze: { network: 'local-only' },
      });
      await expect(capture(config)).rejects.toThrow(/freeze\.network could not hold the frame http:\/\/localhost:\d+\/frame \(Fetch\.enable: injected failure\), so/);
      // The frame was resumed, not left paused: the app's page and its frame still answer.
      const frame = app.frames().find(candidate => candidate.url().endsWith('/frame'));
      expect(await frame?.evaluate(() => document.title)).toBe('/frame');
    });

    it('fails the capture when a hold fails after the last shot, and removes the image', async () => {
      // A second window whose frame starts after `load`; its holds answer with the failure 4 s later, after the shot.
      const late = await browser.newPage();
      try {
        await late.goto(`${server.url}?late`);
        inject.fail = 'frame';
        inject.delayMs = 4_000;
        const config = fixtureConfig(tempDir(), {
          target: { mode: 'cdp', cdpUrl, pageMatch: '?late' },
          ready: undefined,
          viewport: { width: 320, height: 200 },
          shots: [{ id: 'page' }],
          freeze: { network: 'local-only' },
          timeouts: { networkIdleMs: 0 },
        });
        await expect(capture(config)).rejects.toThrow(/freeze\.network could not hold the frame http:\/\/localhost:\d+\/frame \(Fetch\.enable: injected failure\)/);
        expect(existsSync(`${config.root}/showcase-out/raw/en/page.png`)).toBe(false);
      } finally {
        await late.close();
      }
    });
  });
});

describe('letting go of an attached app', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('names a step that runs past the bound and says the app may stay held a few more seconds', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const step = teardown('letting go of freeze.network', () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(TEARDOWN_MS);
    await step;
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/letting go of freeze\.network did not finish within 15 s .*The app may stay held for a few more seconds while that step finishes\./),
    );
    warn.mockRestore();
  });
});
