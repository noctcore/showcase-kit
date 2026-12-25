import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { ShowcaseError } from '../src/errors.js';
import { log } from '../src/log.js';
import { FIXTURES, fixtureConfig, freePort, isAlive, serveFixture, tempDir, type FixtureServer } from './helpers.js';

async function dims(path: string): Promise<[number | undefined, number | undefined, string | undefined]> {
  const meta = await sharp(path).metadata();
  return [meta.width, meta.height, meta.format];
}

async function pixelAt(path: string, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  const offset = (y * info.width + x) * info.channels;
  return [...data.subarray(offset, offset + 3)];
}

function readPids(file: string): { server: number; grandchild: number } {
  return JSON.parse(readFileSync(file, 'utf8')) as { server: number; grandchild: number };
}

describe('capture, url mode', () => {
  let server: FixtureServer;
  beforeAll(async () => {
    server = await serveFixture();
  });
  afterAll(async () => {
    await server.close();
  });

  it('captures scrolled shots with the same pixels with waitUntil: domcontentloaded as with load', async () => {
    // A tall striped page with a button far below the fold: a click nav makes Playwright scroll it into view.
    const tall = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><body style="margin:0;height:3000px;
background:repeating-linear-gradient(#e11d48 0 40px, #2563eb 40px 80px, #16a34a 80px 120px)">
<button id="far" style="position:absolute;top:1500px;left:20px;font-size:32px">far</button></body>`);
    });
    await new Promise<void>(done => tall.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${String((tall.address() as AddressInfo).port)}/`;
    const scrollTo = (y: number) => async (page: Page) => {
      await page.evaluate(top => window.scrollTo(0, top), y);
    };
    const shot = async (waitUntil: 'load' | 'domcontentloaded') => {
      const config = fixtureConfig(tempDir(), {
        target: { mode: 'url', url, waitUntil },
        ready: undefined,
        shots: [
          { id: 'top' },
          { id: 'clicked', nav: { click: '#far' } },
          { id: 'small', nav: scrollTo(100) },
          { id: 'deep', nav: scrollTo(2100) },
        ],
      });
      const { files } = await capture(config);
      return Promise.all(files.map(async file => (await sharp(file.path).raw().toBuffer({ resolveWithObject: true })).data));
    };
    try {
      const [loaded, early] = [await shot('load'), await shot('domcontentloaded')];
      expect(early).toHaveLength(4);
      // Not all white, and the scroll really moved the view.
      expect(new Set(early.map(data => data.toString('base64'))).size).toBe(4);
      for (const [index, data] of early.entries()) expect(data.equals(loaded[index] ?? Buffer.alloc(0)), `shot ${String(index)}`).toBe(true);
    } finally {
      tall.closeAllConnections();
      await new Promise<void>(done => tall.close(() => done()));
    }
  });

  it('captures the same pixels with waitUntil: domcontentloaded as with load', async () => {
    const shot = async (waitUntil: 'load' | 'domcontentloaded') => {
      const config = fixtureConfig(tempDir(), { target: { mode: 'url', url: server.url, waitUntil } });
      const { files } = await capture(config, { only: ['home', 'settings'] });
      return Promise.all(files.map(async file => (await sharp(file.path).raw().toBuffer({ resolveWithObject: true })).data));
    };
    const [loaded, early] = [await shot('load'), await shot('domcontentloaded')];
    expect(early).toHaveLength(2);
    for (const [index, data] of early.entries()) expect(data.equals(loaded[index] ?? Buffer.alloc(0))).toBe(true);
  });

  it('warns with the shot id when web fonts do not settle on a page that fired load', async () => {
    // The font is asked for only once load has fired, and its server never answers. The ready selector appears after
    // the request has started, so the shot is taken with the font still pending.
    const slow = createServer((request, response) => {
      if (request.url === '/slow.woff2') return;
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><p>text</p><script>
addEventListener('load', () => {
  const font = new FontFace('Slow', 'url(/slow.woff2)');
  document.fonts.add(font);
  font.load();
  document.body.dataset.fontRequested = '';
});
</script>`);
    });
    await new Promise<void>(done => slow.listen(0, '127.0.0.1', done));
    const warn = vi.spyOn(log, 'warn');
    let state: [DocumentReadyState, FontFaceSetLoadStatus] | undefined;
    try {
      const config = fixtureConfig(tempDir(), {
        target: { mode: 'url', url: `http://127.0.0.1:${String((slow.address() as AddressInfo).port)}/`, waitUntil: 'domcontentloaded' },
        ready: 'body[data-font-requested]',
        timeouts: { networkIdleMs: 0 },
        shots: [
          {
            id: 'slow-font',
            nav: async (page: Page) => {
              state = await page.evaluate((): [DocumentReadyState, FontFaceSetLoadStatus] => [document.readyState, document.fonts.status]);
            },
          },
        ],
      });
      const { files } = await capture(config);
      expect(files).toHaveLength(1);
      expect(state).toEqual(['complete', 'loading']);
      const messages = warn.mock.calls.map(([message]) => message).filter(message => message.includes('web fonts'));
      expect(messages).toEqual([
        "  slow-font: web fonts did not settle within 3000ms (the wait is limited because target.waitUntil is not 'load'), so the shot may use fallback fonts",
      ]);
      expect(messages[0]).not.toContain('has not fired load');
    } finally {
      warn.mockRestore();
      slow.closeAllConnections();
      await new Promise<void>(done => slow.close(() => done()));
    }
  });

  it('captures every shot at viewport x DPR, in every language', async () => {
    const root = tempDir();
    const config = fixtureConfig(root, {
      target: { mode: 'url', url: server.url },
      langs: ['en', 'pl'],
      setup: async ({ page, lang }) => {
        await page.evaluate(value => localStorage.setItem('fixture.lang', value), lang);
        await page.reload();
      },
    });
    const { files } = await capture(config);

    expect(files.map(file => `${file.lang}/${file.id}`)).toEqual([
      'en/home',
      'en/settings',
      'en/about',
      'pl/home',
      'pl/settings',
      'pl/about',
    ]);
    for (const file of files) {
      expect(file.path).toBe(join(root, 'showcase-out', 'raw', file.lang, `${file.id}.png`));
      expect(await dims(file.path)).toEqual([1280, 800, 'png']);
    }
    // Navigation really happened: each view looks different, and so does each language.
    const bytes = files.map(file => readFileSync(file.path).toString('base64'));
    expect(new Set(bytes).size).toBe(files.length);
  });

  it('is deterministic: animations and the caret do not change the pixels', async () => {
    const config = fixtureConfig(tempDir(), { target: { mode: 'url', url: server.url }, shots: [{ id: 'home' }] });
    const first = readFileSync((await capture(config)).files[0]!.path);
    await new Promise(resolve => setTimeout(resolve, 450));
    const second = readFileSync((await capture(config)).files[0]!.path);
    expect(second.equals(first)).toBe(true);
  });

  it('honours --only and a different DPR', async () => {
    const config = fixtureConfig(tempDir(), { target: { mode: 'url', url: server.url }, deviceScaleFactor: 1 });
    const { files } = await capture(config, { only: ['settings'] });
    expect(files.map(file => file.id)).toEqual(['settings']);
    expect(await dims(files[0]!.path)).toEqual([640, 400, 'png']);
  });

  it('fails loudly when the ready selector never appears', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'url', url: server.url },
      ready: '#never-there',
      timeouts: { readyMs: 1_500 },
    });
    await expect(capture(config)).rejects.toThrow(/ready selector #never-there did not appear/);
  });

  it('reports failed shots and still writes the others', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'url', url: server.url },
      shots: [{ id: 'home' }, { id: 'broken', nav: '[data-view="missing"]' }],
      timeouts: { shotMs: 1_000 },
    });
    const error = await capture(config).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShowcaseError);
    expect((error as Error).message).toMatch(/^1 shot\(s\) failed \(1 captured\):\n {2}- en\/broken: /);
  });
});

describe('capture, url mode with a start command', () => {
  it('starts the app, waits for it, and kills the whole process tree afterwards', async () => {
    const root = tempDir();
    const port = await freePort();
    const pidFile = join(root, 'pids.json');
    const serve = join(FIXTURES, 'serve.mjs');
    const config = fixtureConfig(root, {
      target: {
        mode: 'url',
        url: `http://127.0.0.1:${String(port)}/`,
        start: `node "${serve}" --port ${String(port)} --pid-file "${pidFile}" --delay-ms 800`,
        readyTimeoutMs: 20_000,
      },
      shots: [{ id: 'home' }, { id: 'settings', nav: '[data-view="settings"]' }],
    });
    const result = await capture(config);
    expect(result.files).toHaveLength(2);
    expect(result).not.toHaveProperty('startedPid');

    const pids = readPids(pidFile);
    for (const pid of [pids.server, pids.grandchild]) {
      expect(isAlive(pid), `pid ${String(pid)} should be gone`).toBe(false);
    }
  });

  it('kills the tree when the capture fails too', async () => {
    const root = tempDir();
    const port = await freePort();
    const pidFile = join(root, 'pids.json');
    const config = fixtureConfig(root, {
      target: {
        mode: 'url',
        url: `http://127.0.0.1:${String(port)}/`,
        start: `node "${join(FIXTURES, 'serve.mjs')}" --port ${String(port)} --pid-file "${pidFile}"`,
      },
      ready: '#never-there',
      timeouts: { readyMs: 1_000 },
    });
    await expect(capture(config)).rejects.toThrow(/ready selector/);
    const pids = readPids(pidFile);
    expect(isAlive(pids.server)).toBe(false);
    expect(isAlive(pids.grandchild)).toBe(false);
  });

  it('explains a start command that dies before the app answers', async () => {
    const port = await freePort();
    const config = fixtureConfig(tempDir(), {
      target: {
        mode: 'url',
        url: `http://127.0.0.1:${String(port)}/`,
        start: 'node -e "console.error(42); process.exit(3)"',
      },
    });
    await expect(capture(config)).rejects.toThrow(/exited \(code 3\) before .* answered\.\nLast output:\n42/);
  });
});

describe('capture, cdp mode', () => {
  let server: FixtureServer;
  let browser: Browser;
  let cdpUrl: string;

  beforeAll(async () => {
    server = await serveFixture();
    const port = await freePort();
    cdpUrl = `http://127.0.0.1:${String(port)}`;
    // Stands in for an Electron app started with --remote-debugging-port: a browser the kit did not
    // launch, with a window size of its own.
    browser = await chromium.launch({ args: [`--remote-debugging-port=${String(port)}`] });
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.goto(server.url);
    await browser.newPage(); // an about:blank decoy that pageMatch must skip
  });
  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  it('attaches to the matching page and captures at the configured size', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl, pageMatch: '127.0.0.1' },
      shots: [
        { id: 'home', nav: '[data-view="home"]' },
        { id: 'settings', nav: '[data-view="settings"]' },
      ],
    });
    const { files } = await capture(config);
    expect(files.map(file => file.id)).toEqual(['home', 'settings']);
    for (const file of files) {
      expect(await dims(file.path)).toEqual([1280, 800, 'png']);
    }
    // The app's page is still open after the kit disconnects, back at its own size.
    const page = browser
      .contexts()
      .flatMap(context => context.pages())
      .find(candidate => candidate.url().startsWith(server.url));
    expect(page).toBeDefined();
    expect(await page!.evaluate(() => window.innerWidth)).toBe(900);
  });

  it('grows a window smaller than the viewport, and keeps the size across a reload in setup', async () => {
    // An app window of 400x300, as a small Electron window would be.
    const small = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await small.goto(`${server.url}?small`);
    const shots = [{ id: 'settings', nav: '[data-view="settings"]' }];
    const cdp = await capture(
      fixtureConfig(tempDir(), {
        target: { mode: 'cdp', cdpUrl, pageMatch: '?small' },
        shots,
        setup: async ({ page }) => {
          await page.reload();
        },
      }),
    );
    const url = await capture(fixtureConfig(tempDir(), { target: { mode: 'url', url: server.url }, shots }));
    const [cdpFile, urlFile] = [cdp.files[0]!.path, url.files[0]!.path];
    expect(await dims(cdpFile)).toEqual([1280, 800, 'png']);
    // Far corner and a settings tile: the page really laid out at 640x400, not a clipped 400x300.
    for (const [x, y] of [
      [1270, 790],
      [1100, 200],
      [700, 250],
    ] as const) {
      const [a, b] = [await pixelAt(cdpFile, x, y), await pixelAt(urlFile, x, y)];
      expect(a, `pixel ${String(x)},${String(y)}`).toEqual(b);
    }
    await small.close();
  });

  it('removes the styles it injects from the live app', async () => {
    const app = browser
      .contexts()
      .flatMap(context => context.pages())
      .find(candidate => candidate.url() === server.url)!;
    const styles = (): Promise<number> => app.evaluate(() => document.querySelectorAll('style').length);
    const before = await styles();
    await capture(
      fixtureConfig(tempDir(), {
        target: { mode: 'cdp', cdpUrl, pageMatch: server.url },
        css: 'main { outline: 4px solid red; }',
        shots: [
          { id: 'home', nav: '[data-view="home"]' },
          { id: 'settings', nav: '[data-view="settings"]' },
        ],
      }),
    );
    expect(await styles()).toBe(before);
    expect(await app.evaluate(() => getComputedStyle(document.querySelector('main')!).outlineStyle)).toBe('none');
  });

  it('freezes animations over CDP too', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl, pageMatch: '127.0.0.1' },
      shots: [{ id: 'home', nav: '[data-view="home"]' }],
    });
    const first = readFileSync((await capture(config)).files[0]!.path);
    await new Promise(resolve => setTimeout(resolve, 450));
    const second = readFileSync((await capture(config)).files[0]!.path);
    expect(second.equals(first)).toBe(true);
  });

  it('names the open pages when nothing matches', async () => {
    const config = fixtureConfig(tempDir(), {
      target: { mode: 'cdp', cdpUrl, pageMatch: 'no-such-app' },
      timeouts: { readyMs: 500 },
    });
    await expect(capture(config)).rejects.toThrow(
      /No page on the CDP connection matches no-such-app\. Open pages: .*127\.0\.0\.1/,
    );
  });
});
