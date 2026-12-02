import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { fixtureConfig, freePort, serveFixture, tempDir, type FixtureServer } from './helpers.js';

// url mode picks a free port for the kit's own DevTools connection, then launches Chromium on it. Another program can
// take the port in between, and its DevTools endpoint then answers instead. Here another browser holds the port the
// kit picks: the capture must refuse it and fail closed, not hold that browser's pages or run with the network open.

const port = vi.hoisted(() => ({ value: 0 }));

vi.mock('../src/freeze-network.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/freeze-network.js')>();
  return { ...real, freePort: async (): Promise<number> => port.value };
});

describe('freeze.network, url mode', () => {
  let other: Browser;
  let server: FixtureServer;

  beforeAll(async () => {
    port.value = await freePort();
    other = await chromium.launch({ args: [`--remote-debugging-port=${String(port.value)}`] });
    server = await serveFixture();
  });

  afterAll(async () => {
    await other.close();
    await server.close();
  });

  it('fails closed when another browser answers on the DevTools port', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'url', url: server.url },
      shots: [{ id: 'page', delayMs: 0 }],
      freeze: { network: 'local-only' },
    });
    await expect(capture(config)).rejects.toThrow(/found another browser .* did not run with the network open/);
    // Nothing was left attached to the other browser.
    const session = await other.newBrowserCDPSession();
    const { targetInfos } = await session.send('Target.getTargets');
    await session.detach();
    expect(targetInfos.filter(info => info.attached && info.type !== 'browser')).toEqual([]);
  });
});
