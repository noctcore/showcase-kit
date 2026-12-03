import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config/resolve.js';
import type { FrameOptions, ResolvedConfig, ShowcaseConfig } from '../src/config/types.js';
import { frameHtml, readmeLayout } from '../src/frame/template.js';
import { heroHtml } from '../src/hero.js';
import { fixtureInput, tempDir } from './helpers.js';

/**
 * The frame, hero and portfolio pages draw their text with the bundled fonts on every system: Manrope for titles,
 * address bars and the hero, JetBrains Mono for the `terminal` style's tab. Chromium reports which font file really
 * drew a node (`CSS.getPlatformFontsForNode`); an installed font reports `isCustomFont: false`.
 */

const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'golden');
/** Set `UPDATE_GOLDEN=1` to rewrite the committed title bar goldens (then check them in by eye). */
const UPDATE = process.env.UPDATE_GOLDEN === '1';

let browser: Browser;
let root: string;

beforeAll(async () => {
  browser = await chromium.launch();
  root = tempDir();
});

afterAll(async () => {
  await browser.close();
});

function config(overrides: Partial<ShowcaseConfig> = {}): ResolvedConfig {
  return resolveConfig(fixtureInput({ target: { mode: 'url', url: 'http://127.0.0.1:9/' }, ...overrides }), root);
}

async function open(html: string, size: { width: number; height: number }, deviceScaleFactor = 1): Promise<Page> {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor });
  const page = await context.newPage();
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(async () => {
    await Promise.all([...document.fonts].map(face => face.load()));
    await document.fonts.ready;
  });
  return page;
}

/** The fonts Chromium drew the innermost element holding `text` with. */
async function fontsFor(page: Page, text: string): Promise<{ familyName: string; isCustomFont: boolean }[]> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  // The DOM agent only resolves nodes after the document has been requested.
  await cdp.send('DOM.getDocument', { depth: -1 });
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: `[...document.querySelectorAll('body *')].filter(el => el.textContent.trim() === ${JSON.stringify(text)}).pop()`,
  });
  if (!result.objectId) throw new Error(`no element holds "${text}"`);
  const { nodeId } = await cdp.send('DOM.requestNode', { objectId: result.objectId });
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  // Older Chromium builds (the Playwright floor) name the font backend after the family, as in
  // "Manrope ExtraLight (Fontations)"; the family is what this test checks.
  return fonts.map(({ familyName, isCustomFont }) => ({
    familyName: familyName.replace(/ \(Fontations\)$/, ''),
    isCustomFont,
  }));
}

const IMAGE = { width: 480, height: 300 };
/** A plain grey screenshot: the tests only look at the chrome around it. */
const SCREENSHOT = `data:image/png;base64,${(
  await sharp({ create: { ...IMAGE, channels: 3, background: '#808080' } }).png().toBuffer()
).toString('base64')}`;

function framePage(frame: FrameOptions, title: string, address?: string): { html: string; size: { width: number; height: number } } {
  const resolved = config({ frame }).frame;
  const layout = readmeLayout(resolved, IMAGE);
  const size = { width: Math.round(layout.canvas.width), height: Math.round(layout.canvas.height) };
  return { html: frameHtml({ frame: resolved, layout, imageSrc: SCREENSHOT, title, address }), size };
}

// A variable font reports the name of its default instance (ExtraLight); the weight axis is applied on top.
const MANROPE = [{ familyName: 'Manrope ExtraLight', isCustomFont: true }];

describe('bundled UI font', () => {
  it('draws frame titles and the address bar with the bundled Manrope in every style', async () => {
    for (const style of ['window', 'minimal', 'windows'] as const) {
      const { html, size } = framePage({ style }, `Fixture ${style} title`);
      const page = await open(html, size);
      expect(await fontsFor(page, `Fixture ${style} title`), style).toEqual(MANROPE);
      await page.context().close();
    }
    const { html, size } = framePage({ style: 'browser' }, 'unused', 'fixture.example/settings');
    const page = await open(html, size);
    expect(await fontsFor(page, 'fixture.example/settings')).toEqual(MANROPE);
    await page.context().close();
  });

  it('draws the terminal tab title with the bundled JetBrains Mono', async () => {
    const { html, size } = framePage({ style: 'terminal' }, 'queue --watch');
    const page = await open(html, size);
    expect(await fontsFor(page, 'queue --watch')).toEqual([{ familyName: 'JetBrains Mono', isCustomFont: true }]);
    await page.context().close();
  });

  it('draws the hero name and tagline with the bundled Manrope, at the weights the hero asks for', async () => {
    const hero = config({ hero: { tagline: 'Framed screenshots for every README.', layout: 'row' } });
    const raw = { path: 'raw.png', data: Buffer.from(SCREENSHOT.split(',')[1]!, 'base64'), cssWidth: IMAGE.width, cssHeight: IMAGE.height };
    const windows = hero.hero.shots.map(id => ({ shot: hero.shots.find(shot => shot.id === id)!, raw }));
    const [width, height] = hero.hero.size;
    const page = await open(heroHtml(hero, { windows, logo: undefined }), { width, height });
    expect(await fontsFor(page, 'Fixture App')).toEqual(MANROPE);
    expect(await fontsFor(page, 'Framed screenshots for every README.')).toEqual(MANROPE);
    // The variable face covers 700, so the name is real Bold, not a synthesized bold.
    const weight = await page.evaluate(() => getComputedStyle(document.querySelector('.name')!).fontWeight);
    expect(weight).toBe('700');
    await page.context().close();
  });

  it('inlines the fonts: a frame page makes no request', async () => {
    const { html, size } = framePage({ style: 'terminal' }, 'offline');
    const context = await browser.newContext({ viewport: size });
    const page = await context.newPage();
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(async () => {
      await Promise.all([...document.fonts].map(face => face.load()));
    });
    expect(requests.filter(url => !url.startsWith('data:'))).toEqual([]);
    await context.close();
  });
});

/**
 * Cross-system check: the title bar of a framed window, rendered here, matches a golden rendered on another system.
 * The font file is the same everywhere, so text width and placement must match; only the rasterizer's antialiasing
 * (CoreText, FreeType, DirectWrite) is allowed to differ, within the stated tolerance.
 */
const TOLERANCE = {
  /** The text's ink box may move by at most this many device pixels on any edge. */
  inkBox: 1,
  /** Mean absolute difference of the title bar's grey levels, 0 to 255. */
  meanDiff: 4,
};

async function titleBar(theme: 'light' | 'dark'): Promise<{ data: Buffer; width: number; height: number }> {
  const { html, size } = framePage({ style: 'window', theme, background: '#000000', padding: 0, shadow: false }, 'Showcase Kit: framed screenshots');
  const page = await open(html, size, 2);
  // The bar is the top 40 CSS pixels and the lights sit left of x = 70. The crop keeps clear of the window outline
  // along the top and the bar's bottom border, so it holds the bar color and the title alone.
  const png = await page.screenshot({ clip: { x: 70, y: 4, width: IMAGE.width - 140, height: 32 }, scale: 'device' });
  await page.context().close();
  const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** The box around every pixel that differs from the bar color by more than a faint antialiasing edge. */
function inkBox({ data, width, height }: { data: Buffer; width: number; height: number }): [number, number, number, number] {
  const bar = data[0]!;
  let [left, top, right, bottom] = [width, height, -1, -1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(data[y * width + x]! - bar) > 24) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return [left, top, right, bottom];
}

describe('frame title across systems', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`matches the golden ${theme} title bar within the stated tolerance`, async () => {
      const golden = join(GOLDEN_DIR, `frame-title-${theme}.png`);
      const actual = await titleBar(theme);
      if (UPDATE || !existsSync(golden)) {
        mkdirSync(GOLDEN_DIR, { recursive: true });
        writeFileSync(golden, await sharp(actual.data, { raw: { width: actual.width, height: actual.height, channels: 1 } }).png().toBuffer());
        if (!UPDATE) throw new Error(`wrote a missing golden ${golden}; check it in`);
      }
      const expected = await sharp(readFileSync(golden)).greyscale().raw().toBuffer({ resolveWithObject: true });
      expect([actual.width, actual.height]).toEqual([expected.info.width, expected.info.height]);
      let total = 0;
      for (let index = 0; index < actual.data.length; index++) total += Math.abs(actual.data[index]! - expected.data[index]!);
      const mean = total / actual.data.length;
      const box = inkBox(actual);
      const goldenBox = inkBox({ data: expected.data, width: expected.info.width, height: expected.info.height });
      const report = `mean diff ${mean.toFixed(3)}, ink box ${box.join(',')} vs golden ${goldenBox.join(',')}`;
      // Logged on every run, so CI shows how close each system comes.
      console.info(`${theme} title bar on ${process.platform}: ${report}`);
      for (let edge = 0; edge < 4; edge++) expect(Math.abs(box[edge]! - goldenBox[edge]!), report).toBeLessThanOrEqual(TOLERANCE.inkBox);
      expect(mean, report).toBeLessThanOrEqual(TOLERANCE.meanDiff);
    });
  }
});
