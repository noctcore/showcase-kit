import { constants } from 'node:fs';
import { mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import sharp, { type Metadata } from 'sharp';
import type { CapturedFile } from './capture.js';
import type { ResolvedImageConfig, ResolvedImageShot } from './config/types.js';
import { ShowcaseError } from './errors.js';
import { log } from './log.js';
import { outputPath } from './paths.js';
import { startCommand } from './process.js';
import { fillTemplate } from './template.js';

/** Raster formats a shot may come in. Vector formats are left out: they can pull in other files while rendering. */
const READABLE = new Set(['png', 'jpeg', 'webp', 'gif', 'avif', 'tiff', 'heif']);
/** A side shorter than this is a stray pixel, not a screenshot; longer than this is not one either. */
const MIN_SIDE = 16;
const MAX_SIDE = 16_384;
/** Larger files are not screenshots, and are read whole. */
const MAX_BYTES = 256 * 1024 * 1024;

/** True when `path` is `dir` or inside it. Both must already be absolute and, for symlinks, resolved. */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Run `target.run` to completion in its own process tree. A non-zero exit or a timeout fails the capture. */
async function runCommand(config: ResolvedImageConfig): Promise<void> {
  const { run, cwd, env, runTimeoutMs } = config.target;
  if (run === undefined) return;
  log.info(`Running \`${run}\``);
  const started = startCommand(run, { cwd, env, label: 'run' });
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<'timeout'>(done => {
      timer = setTimeout(done, runTimeoutMs, 'timeout');
    });
    const result = await Promise.race([started.exited, timeout]);
    if (result === 'timeout') {
      throw new ShowcaseError(
        `\`${run}\` did not exit within ${String(runTimeoutMs)}ms (target.runTimeoutMs).` +
          (started.tail() ? `\nLast output:\n${started.tail()}` : ''),
      );
    }
    if (result !== 0) {
      throw new ShowcaseError(
        `\`${run}\` exited with ${result === null ? 'an error' : `code ${String(result)}`}.` +
          (started.tail() ? `\nLast output:\n${started.tail()}` : ''),
      );
    }
  } finally {
    clearTimeout(timer);
    await started.stop();
  }
}

/** Find the shot's file, refusing anything that is not a regular file inside `target.dir`, symlinks included. */
async function sourceFile(config: ResolvedImageConfig, realDir: string, shot: ResolvedImageShot, lang: string): Promise<string> {
  const src = fillTemplate(shot.src, { lang, id: shot.id, slug: config.slug });
  const path = resolve(config.target.dir, src);
  if (!isInside(config.target.dir, path)) {
    throw new ShowcaseError(`src "${src}" is outside target.dir`);
  }
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new ShowcaseError(`${path} does not exist`);
  }
  if (!isInside(realDir, real)) {
    throw new ShowcaseError(`src "${src}" resolves to ${real}, outside target.dir (a symlink points out of it)`);
  }
  return real;
}

/**
 * Read a source through one open handle: what is checked (a regular file, a sane size) is what is read, so a link
 * swapped in after `sourceFile` cannot redirect the copy. O_NOFOLLOW refuses a link in the last path component.
 */
export async function readSource(source: string): Promise<Buffer> {
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
    throw new ShowcaseError(`${source} cannot be opened (missing, or swapped for a link)`);
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ShowcaseError(`${source} is not a file`);
    if (info.size > MAX_BYTES) throw new ShowcaseError(`${source} is larger than ${String(MAX_BYTES)} bytes`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Check one image and put a PNG of it at `out`: a PNG is written as it is, any other format is converted. */
async function copyImage(source: string, out: string): Promise<{ width: number; height: number }> {
  const data = await readSource(source);
  let meta: Metadata;
  try {
    meta = await sharp(data).metadata();
  } catch {
    throw new ShowcaseError(`${source} is not an image sharp can read`);
  }
  const { format, width, height } = meta;
  if (format === undefined || !READABLE.has(format) || !width || !height) {
    throw new ShowcaseError(`${source} is not a PNG or another supported image (${[...READABLE].join(', ')})`);
  }
  if (Math.min(width, height) < MIN_SIDE || Math.max(width, height) > MAX_SIDE) {
    throw new ShowcaseError(
      `${source} is ${String(width)}x${String(height)}: each side must be between ${String(MIN_SIDE)} and ${String(MAX_SIDE)} pixels`,
    );
  }
  await mkdir(dirname(out), { recursive: true });
  if (format === 'png') await writeFile(out, data);
  else await sharp(data).png().toFile(out);
  return { width, height };
}

/**
 * Image mode "capture": run `target.run` if set, then check each shot's file and copy it to the raw folder, so
 * frame, hero, portfolio and the README read it like any capture. It opens no browser and never loads Playwright.
 */
export async function captureImage(
  config: ResolvedImageConfig,
  shots: ResolvedImageShot[],
  langs: string[],
): Promise<{ files: CapturedFile[]; failures: string[] }> {
  await runCommand(config);
  let realDir: string;
  try {
    realDir = await realpath(config.target.dir);
  } catch {
    throw new ShowcaseError(`target.dir ${config.target.dir} does not exist. Make the images first, or set target.run.`);
  }
  const files: CapturedFile[] = [];
  const failures: string[] = [];
  // Resolve every source first: an output may not land on any shot's source, or an earlier copy would destroy a
  // later shot's input.
  const jobs: { lang: string; shot: ResolvedImageShot; out: string; source: string | Error }[] = [];
  const sources = new Set<string>();
  for (const lang of langs) {
    for (const shot of shots) {
      const out = outputPath(config, config.outputs.raw, lang, shot.id);
      const source = await sourceFile(config, realDir, shot, lang).catch((error: Error) => error);
      if (typeof source === 'string') sources.add(source);
      jobs.push({ lang, shot, out, source });
    }
  }
  for (const { lang, shot, out, source } of jobs) {
    try {
      if (source instanceof Error) throw source;
      const existing = await realpath(out).catch(() => undefined);
      if (existing !== undefined && sources.has(existing)) {
        throw new ShowcaseError(`${out} is also a shot's source (outputs.raw); point target.dir somewhere else`);
      }
      const { width, height } = await copyImage(source, out);
      files.push({ lang, id: shot.id, path: out, width, height });
      log.info(`  ok    ${lang}/${shot.id}  ${String(width)}x${String(height)}  ${relative(process.cwd(), out)}`);
    } catch (error) {
      const message = (error as Error).message.split('\n')[0] ?? String(error);
      failures.push(`${lang}/${shot.id}: ${message}`);
      log.error(`  FAIL  ${lang}/${shot.id}: ${message}`);
    }
  }
  return { files, failures };
}
