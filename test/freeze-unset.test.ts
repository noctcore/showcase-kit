import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { resolveConfig } from '../src/config/resolve.js';
import type { ResolvedConfig } from '../src/config/types.js';
import { FIXTURES, freePort, tempDir } from './helpers.js';

// A config without `freeze` must capture exactly as 0.3.1 did. The gallery's own app is the fixture, and a passthrough
// spy on the kit's browser records every context option and every call `freeze` could make: with the block unset,
// the context gets the 0.3.1 options and nothing else is called. (The bytes were compared against a 0.3.1 build by
// hand when the block landed; this test keeps the code path from drifting.)

const spy = vi.hoisted(() => ({ options: [] as BrowserContextOptions[], calls: [] as string[] }));

const CONTEXT_CALLS = ['route', 'routeWebSocket', 'addInitScript', 'setExtraHTTPHeaders', 'grantPermissions'] as const;
const PAGE_CALLS = ['reload', 'route', 'routeWebSocket', 'addInitScript'] as const;

function record<T extends object>(target: T, names: readonly string[], label: string): void {
  for (const name of names) {
    const original = Reflect.get(target, name) as (...args: unknown[]) => unknown;
    Reflect.set(target, name, (...args: unknown[]) => {
      spy.calls.push(`${label}.${name}`);
      return original.apply(target, args);
    });
  }
}

vi.mock('../src/browser.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/browser.js')>();
  return {
    ...real,
    launchBrowser: async (config: ResolvedConfig, extraArgs?: string[]): Promise<Browser> => {
      const browser = await real.launchBrowser(config, extraArgs);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options?: BrowserContextOptions): Promise<BrowserContext> => {
        spy.options.push(options ?? {});
        const context = await newContext(options);
        record(context, CONTEXT_CALLS, 'context');
        record(context.clock, ['install', 'setFixedTime', 'setSystemTime'], 'context.clock');
        const newPage = context.newPage.bind(context);
        context.newPage = async (): Promise<Page> => {
          const page = await newPage();
          record(page, PAGE_CALLS, 'page');
          record(page.mouse, ['move'], 'page.mouse');
          return page;
        };
        return context;
      };
      return browser;
    },
  };
});

const GALLERY = resolve(FIXTURES, '..', '..', 'site', 'gallery');

async function galleryConfig(extra: Record<string, unknown>): Promise<ResolvedConfig> {
  const gallery = (await import(pathToFileURL(join(GALLERY, 'showcase.config.mjs')).href)) as {
    default: Record<string, unknown> & { target: Record<string, unknown> };
  };
  const port = await freePort();
  return resolveConfig(
    {
      ...gallery.default,
      target: { ...gallery.default.target, url: `http://127.0.0.1:${String(port)}/`, start: `node server.mjs --port ${String(port)}` },
      langs: ['en'],
      outputs: { raw: join(tempDir(), '{lang}', '{id}.png'), readme: false },
      ...extra,
    },
    GALLERY,
  );
}

describe('freeze unset', () => {
  it('captures the gallery with the 0.3.1 context options and no freeze calls', async () => {
    spy.options.length = 0;
    spy.calls.length = 0;
    const { files } = await capture(await galleryConfig({}));
    expect(files.map(file => file.id)).toEqual(['tonight', 'log', 'gear']);
    expect(spy.options).toStrictEqual([
      { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2, colorScheme: 'dark', reducedMotion: 'reduce', locale: 'en' },
    ]);
    expect(spy.calls).toEqual([]);
  });

  it('sees the calls when freeze is set, so the check above can fail', async () => {
    spy.options.length = 0;
    spy.calls.length = 0;
    await capture(
      await galleryConfig({
        shots: [{ id: 'tonight', nav: '[data-view="tonight"]' }],
        hero: { shots: ['tonight'] },
        freeze: { time: 0, timezone: 'UTC', network: 'local-only', localStorage: { a: 'b' }, pointer: 'parked', reloadPerShot: true },
      }),
    );
    expect(spy.options[0]).toMatchObject({ timezoneId: 'UTC', serviceWorkers: 'block' });
    expect(spy.calls).toEqual([
      'context.route',
      'context.routeWebSocket',
      'context.addInitScript',
      'context.clock.setFixedTime',
      'context.addInitScript',
      'page.reload',
      'page.mouse.move',
    ]);
  });
});
