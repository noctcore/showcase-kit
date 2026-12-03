import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capture } from '../src/capture.js';
import type { ShowcaseConfig } from '../src/config/types.js';
import { ShowcaseError } from '../src/errors.js';
import { fixtureConfig, tempDir } from './helpers.js';

// A page that never fires `load` because a cross-origin frame never finishes, while it opens a popup: the shape of the
// Chromium headless shell hang (#45). The hang itself is a race in Chromium, so the frame here never finishes on
// purpose (its server sends the start of the page and holds the rest), which makes the timeout certain on any build.

interface HangServer {
  /** The page, with `?popup=1` to open the popup. */
  url: string;
  close(): Promise<void>;
}

async function serveHang(): Promise<HangServer> {
  const held = new Set<ServerResponse>();
  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    if (pathname === '/') {
      // localhost is another site than 127.0.0.1, so the frame and the popup are cross-origin.
      response.writeHead(200, html).end(`<!doctype html><body><script>
const port = location.port;
const frame = document.createElement('iframe');
frame.src = 'http://localhost:' + port + '/frame';
document.body.append(frame);
if (new URLSearchParams(location.search).has('popup')) window.open('http://localhost:' + port + '/popup', 'hang-popup');
</script></body>`);
    } else if (pathname === '/frame') {
      response.writeHead(200, html).write('<!doctype html><p>frame');
      held.add(response);
    } else {
      response.writeHead(200, html).end('<!doctype html><p>popup</p>');
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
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
    expect(message).toContain(`frame http://localhost:${new URL(server.url).port}/frame was still loading`);
    expect(message).toContain('https://issues.chromium.org/issues/581925564');
    expect(message).toContain('https://github.com/microsoft/playwright/issues/43629');
    // The kit launched the default headless shell, so it names the build that does not hang.
    expect(message).toContain("browser: { channel: 'chromium' }");
    expect(message).toContain('timeouts.readyMs');
  });

  it('points at the known limits first when freeze.network is on', async () => {
    const withFreeze = config(`${server.url}?popup=1`, { freeze: { network: 'local-only' } });
    const error = await capture(withFreeze).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShowcaseError);
    expect((error as Error).message).toContain("browser: { channel: 'chromium' } (with freeze.network, read the known limits");
  });

  it('does not suggest another build when the config already picked one', async () => {
    const error = await capture(config(`${server.url}?popup=1`, { browser: { channel: 'chromium' } })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShowcaseError);
    expect((error as Error).message).toContain('https://issues.chromium.org/issues/581925564');
    expect((error as Error).message).not.toContain("channel: 'chromium' }");
  });

  it('leaves a plain timeout alone when no popup opened', async () => {
    const error = await capture(config(server.url)).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(ShowcaseError);
    expect((error as Error).name).toBe('TimeoutError');
  });
});
