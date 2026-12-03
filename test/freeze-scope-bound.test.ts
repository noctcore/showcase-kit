import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { fixtureConfig, freePort, tempDir } from './helpers.js';

// Playwright's `page.route` takes no timeout, and on full Chromium it was seen to wait for good on a page attached over
// CDP (issue 66). The kit bounds the freeze route setup in cdp mode by `timeouts.readyMs`, so a stuck setup fails the
// capture with the step's name instead of hanging it. The hang is stood in for by a setup that never finishes.

vi.mock('../src/freeze.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/freeze.js')>();
  return { ...real, freezeScope: () => new Promise<never>(() => {}) };
});

describe('cdp mode, a freeze route setup that never finishes', () => {
  let server: Server;
  let browser: Browser;
  let app: Page;
  let cdpUrl: string;
  beforeAll(async () => {
    server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<title>app</title>'));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const port = await freePort();
    cdpUrl = `http://127.0.0.1:${String(port)}`;
    browser = await chromium.launch({ args: [`--remote-debugging-port=${String(port)}`] });
    app = await browser.newPage();
    await app.goto(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`);
  });
  afterAll(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });

  it('fails the capture after timeouts.readyMs, naming the step, and leaves the app running', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl },
      ready: undefined,
      shots: [{ id: 'page' }],
      freeze: { time: 0 },
      timeouts: { readyMs: 1_000 },
    });
    await expect(capture(config)).rejects.toThrow('setting up the freeze routes and scripts did not finish within 1000ms on the attached app.');
    expect(await app.title()).toBe('app');
  });
});
