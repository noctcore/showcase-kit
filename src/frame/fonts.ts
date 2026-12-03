import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShowcaseError } from '../errors.js';
import { BUNDLED_FONTS, bundledFontDir } from '../tty/theme.js';

/**
 * The UI font of frame titles, address bars, the hero and portfolio images: Manrope, a variable font (weights 200 to
 * 800, OFL 1.1, see `fonts/Manrope-OFL.txt`) that covers Latin, Latin Extended, Greek and Cyrillic. It is inlined as
 * a data URL, so a render never fetches it and never depends on the fonts installed on the machine.
 */
export const UI_FONT_FILE = 'Manrope.woff2';
/** The family name the pages use. Only the inlined file answers to it, never an installed font. */
export const UI_FAMILY = 'ShowcaseSans';
/** The family name of the `terminal` style's tab title: the bundled JetBrains Mono Regular. */
export const UI_MONO_FAMILY = 'ShowcaseMono';

/**
 * Text in a script the bundled fonts do not cover (CJK, Arabic, Hebrew, Devanagari, emoji and so on) falls back to
 * the machine's fonts, so it is the one part of a frame or hero that can still differ between systems.
 */
export const SANS = `'${UI_FAMILY}',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif`;
export const MONO = `'${UI_MONO_FAMILY}',ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace`;

/**
 * The folder that holds `Manrope.woff2`. The build copies `src/fonts` to `dist/fonts`; this module sits one level
 * below it in source and next to it in a root chunk of `dist`, so both places are tried.
 */
export function uiFontDir(): string {
  const candidates = ['./fonts/', '../fonts/'].map(path => fileURLToPath(new URL(path, import.meta.url)));
  const found = candidates.find(dir => existsSync(resolve(dir, UI_FONT_FILE)));
  if (!found) throw new ShowcaseError(`The bundled UI font is missing; looked in ${candidates.join(' and ')}.`);
  return found;
}

const cache = new Map<string, string>();

function woff2Url(path: string): string {
  let url = cache.get(path);
  if (!url) {
    url = `url(data:font/woff2;base64,${readFileSync(path).toString('base64')}) format('woff2')`;
    cache.set(path, url);
  }
  return url;
}

/**
 * `@font-face` rules for the bundled UI fonts, plus two page rules. `font-synthesis: none`: the browser never fakes a
 * weight or a slant the files do not have. `text-rendering: geometricPrecision`: glyphs keep their unhinted advances
 * and subpixel positions, which Chromium on Linux otherwise rounds to whole pixels, so a title is as wide on Linux as
 * on macOS and Windows. The mono face is only inlined when a page shows it (the `terminal` style).
 */
export function uiFontCss({ mono = false }: { mono?: boolean } = {}): string {
  const sans =
    `@font-face{font-family:'${UI_FAMILY}';font-style:normal;font-weight:200 800;font-display:block;` +
    `src:${woff2Url(resolve(uiFontDir(), UI_FONT_FILE))};}`;
  const monoFace = mono
    ? `@font-face{font-family:'${UI_MONO_FAMILY}';font-style:normal;font-weight:400;font-display:block;` +
      `src:${woff2Url(resolve(bundledFontDir(), BUNDLED_FONTS.file))};}`
    : '';
  return `${sans}${monoFace}\n  html { font-synthesis: none; text-rendering: geometricPrecision; }`;
}
