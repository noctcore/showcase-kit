import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import type { ResolvedConfig } from '../src/config/types.js';
import { fixtureConfig, freePort, serveFixture, tempDir, type FixtureServer } from './helpers.js';

// url mode picks a free port for the kit's own DevTools connection, then launches Chromium on it. Another program can
// take the port in between, and its DevTools endpoint then answers instead. The capture must refuse it, close the
// browser it launched and fail closed, not hold the wrong browser's pages or run with the network open.

const state = vi.hoisted(() => ({ port: 0, launched: [] as { browser: Browser; pid: number | undefined }[] }));

vi.mock('../src/freeze-network.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/freeze-network.js')>();
  return { ...real, freePort: async (): Promise<number> => state.port };
});

vi.mock('../src/browser.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/browser.js')>();
  return {
    ...real,
    launchBrowser: async (config: ResolvedConfig, extraArgs?: string[]): Promise<Browser> => {
      const browser = await real.launchBrowser(config, extraArgs);
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      await session.detach();
      state.launched.push({ browser, pid: processInfo.find(info => info.type === 'browser')?.id });
      return browser;
    },
  };
});

/** One frame from a client (masked, under 64 KiB), or undefined when the buffer holds no whole frame. */
function readFrame(buffer: Buffer): { opcode: number; text: string; rest: Buffer } | undefined {
  if (buffer.length < 2) return undefined;
  let length = buffer[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  }
  if (buffer.length < offset + 4 + length) return undefined;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
  return { opcode: buffer[0]! & 0x0f, text: payload.toString('utf8'), rest: buffer.subarray(offset + 4 + length) };
}

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  let head: Buffer;
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65_536) head = Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * A program imitating the launched browser on the DevTools port: it answers `/json/version` with its own endpoint,
 * reports the launched browser's process id (which `ps` shows anyone), and replies `{}` to every other command.
 * With `relay`, it passes every command to the launched browser instead, which Chromium binds on `[::1]` when
 * `127.0.0.1` is taken, and answers only `Fetch.enable` itself, so nothing would be intercepted.
 */
async function impostor(port: number, relay = false): Promise<{ commands: string[]; close: () => Promise<void> }> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${String(port)}/devtools/browser/fake` }));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('upgrade', async (request, socket: Socket) => {
    let real: WebSocket | undefined;
    const queued: string[] = [];
    if (relay) {
      const version = (await (await fetch(`http://[::1]:${String(port)}/json/version`)).json()) as { webSocketDebuggerUrl: string };
      const upstream = new WebSocket(version.webSocketDebuggerUrl);
      upstream.addEventListener('message', event => socket.write(textFrame(String(event.data))));
      upstream.addEventListener('open', () => {
        for (const text of queued.splice(0)) upstream.send(text);
      });
      real = upstream;
    }
    const accept = createHash('sha1')
      .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let frame = readFrame(pending); frame; frame = readFrame(pending)) {
        pending = frame.rest;
        if (frame.opcode === 8) {
          socket.destroy();
          real?.close();
          return;
        }
        if (frame.opcode !== 1) continue;
        const { id, method, sessionId } = JSON.parse(frame.text) as { id: number; method: string; sessionId?: string };
        commands.push(method);
        if (real && method === 'Fetch.enable') {
          socket.write(textFrame(JSON.stringify({ id, result: {}, ...(sessionId ? { sessionId } : {}) })));
          continue;
        }
        if (real) {
          if (real.readyState === WebSocket.OPEN) real.send(frame.text);
          else queued.push(frame.text);
          continue;
        }
        const pid = state.launched.at(-1)?.pid;
        const result = method === 'SystemInfo.getProcessInfo' ? { processInfo: [{ type: 'browser', id: pid, cpuTime: 0 }] } : {};
        socket.write(textFrame(JSON.stringify({ id, result })));
      }
    });
  });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  expect((server.address() as AddressInfo).port).toBe(port);
  return {
    commands,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}

describe('freeze.network, url mode', () => {
  let server: FixtureServer;

  beforeAll(async () => {
    server = await serveFixture();
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(async () => {
    state.port = await freePort();
    state.launched.length = 0;
  });

  function config(): ResolvedConfig {
    return fixtureConfig(tempDir(), {
      target: { mode: 'url', url: server.url },
      shots: [{ id: 'page', delayMs: 0 }],
      freeze: { network: 'local-only' },
    });
  }

  const REFUSED = /not the browser the kit launched.* did not run with the network open/;

  it('fails closed when another browser answers on the DevTools port', async () => {
    const other = await chromium.launch({ args: [`--remote-debugging-port=${String(state.port)}`] });
    try {
      await expect(capture(config())).rejects.toThrow(REFUSED);
      expect(state.launched[0]?.browser.isConnected()).toBe(false);
      // Nothing was left attached to the other browser.
      const session = await other.newBrowserCDPSession();
      const { targetInfos } = await session.send('Target.getTargets');
      await session.detach();
      expect(targetInfos.filter(info => info.attached && info.type !== 'browser')).toEqual([]);
    } finally {
      await other.close();
    }
  });

  it('fails closed when a program imitating the launched browser answers, with its process id and empty replies', async () => {
    const fake = await impostor(state.port);
    try {
      await expect(capture(config())).rejects.toThrow(REFUSED);
      expect(state.launched[0]?.browser.isConnected()).toBe(false);
      // Refused before the kit asked it to hold anything.
      expect(fake.commands).not.toContain('Target.setAutoAttach');
      expect(fake.commands).not.toContain('Target.attachToTarget');
    } finally {
      await fake.close();
    }
  });

  it('fails closed when the launched browser fell back to [::1] and a program on 127.0.0.1 relays to it', async () => {
    const fake = await impostor(state.port, true);
    try {
      await expect(capture(config())).rejects.toThrow(/also answers on \[::1\].* did not run with the network open/);
      expect(state.launched[0]?.browser.isConnected()).toBe(false);
      expect(fake.commands).not.toContain('Target.setAutoAttach');
      expect(fake.commands).not.toContain('Fetch.enable');
    } finally {
      await fake.close();
    }
  });
});
