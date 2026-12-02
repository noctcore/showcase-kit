import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LOOPBACK_PROBE_MS, refuseLoopbackFallback } from '../src/freeze-network.js';

// url mode checks that `[::1]:<port>` does not also answer `/json/version` (see `refuseLoopbackFallback`). A real
// Chromium answers in milliseconds and a closed port refuses at once, so only a stalled listener reaches the timeout.

let server: Server | undefined;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** A listener on `[::1]` that accepts connections and never answers, or undefined when the host has no IPv6 loopback. */
async function stalledListener(): Promise<number | undefined> {
  const listener = createServer(socket => sockets.push(socket));
  return new Promise(resolve => {
    listener.once('error', () => resolve(undefined));
    listener.listen(0, '::1', () => {
      server = listener;
      resolve((listener.address() as { port: number }).port);
    });
  });
}

describe('the [::1] devtools probe', () => {
  it('gives up on a stalled listener after about 2 s, and lets the capture go on', async ctx => {
    const port = await stalledListener();
    if (port === undefined) ctx.skip();
    expect(LOOPBACK_PROBE_MS).toBe(2_000);
    const started = performance.now();
    await expect(refuseLoopbackFallback(port!)).resolves.toBeUndefined();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(LOOPBACK_PROBE_MS - 100);
    expect(elapsed).toBeLessThan(LOOPBACK_PROBE_MS + 1_500);
  }, 15_000);

  it('passes at once when nothing listens on [::1]', async () => {
    const port = await stalledListener();
    if (port === undefined) return;
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    const started = performance.now();
    await expect(refuseLoopbackFallback(port)).resolves.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
