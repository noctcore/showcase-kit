import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { isInside, readSource } from '../src/capture-image.js';
import { resolveConfig } from '../src/config/resolve.js';
import type { ResolvedConfig } from '../src/config/types.js';
import { frame } from '../src/frame/index.js';
import { FIXTURES, tempDir } from './helpers.js';

const CLI = resolve('dist', 'cli.js');
const INDEX_URL = pathToFileURL(resolve('dist', 'index.js')).href;
const RUN_FIXTURE = join(FIXTURES, 'image-run.mjs');

/** A solid PNG: the stand-in for a screenshot a game or an emulator wrote. */
async function writePng(path: string, width = 320, height = 200, background = '#336699'): Promise<void> {
  mkdirSync(join(path, '..'), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background } }).png().toFile(path);
}

interface Project {
  root: string;
  dir: string;
}

async function project(): Promise<Project> {
  const root = tempDir();
  const dir = join(root, 'shots');
  await writePng(join(dir, 'menu.png'));
  await writePng(join(dir, 'level.png'), 400, 240, '#993366');
  return { root, dir };
}

function config(root: string, overrides: Record<string, unknown> = {}, target: Record<string, unknown> = {}): ResolvedConfig {
  return resolveConfig(
    {
      name: 'Night Maze',
      deviceScaleFactor: 1,
      target: { mode: 'image', dir: 'shots', ...target },
      shots: [
        { id: 'menu', src: 'menu.png', title: 'Menu' },
        { id: 'level', src: 'level.png' },
      ],
      ...overrides,
    },
    root,
  );
}


function cli(args: string[], cwd: string, preload: string[] = []): Promise<{ code: number | null; out: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...preload, CLI, ...args], { cwd });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.on('error', fail);
    child.on('close', code => done({ code, out }));
  });
}

async function writeProject(): Promise<string> {
  const { root } = await project();
  writeFileSync(
    join(root, 'showcase.config.mjs'),
    `import { defineConfig } from '${INDEX_URL}';
export default defineConfig({
  name: 'Night Maze',
  deviceScaleFactor: 1,
  target: { mode: 'image', dir: 'shots' },
  shots: [{ id: 'menu', src: 'menu.png' }, { id: 'level', src: 'level.png' }],
  outputs: { portfolio: { dir: 'portfolio', size: [640, 360] } },
});
`,
  );
  return root;
}

const quote = (value: string): string => JSON.stringify(value);

describe('image mode capture', () => {
  it('copies PNGs to the raw folder byte for byte and reports their size', async () => {
    const { root, dir } = await project();
    const result = await capture(config(root));
    expect(result.files.map(file => [file.id, file.width, file.height])).toEqual([
      ['menu', 320, 200],
      ['level', 400, 240],
    ]);
    const raw = join(root, 'showcase-out', 'raw', 'en');
    expect(readdirSync(raw).sort()).toEqual(['level.png', 'menu.png']);
    expect(readFileSync(join(raw, 'menu.png')).equals(readFileSync(join(dir, 'menu.png')))).toBe(true);
  });

  it('converts other formats to PNG and fills {lang} in src', async () => {
    const root = tempDir();
    const dir = join(root, 'shots');
    mkdirSync(join(dir, 'pl'), { recursive: true });
    await sharp({ create: { width: 64, height: 48, channels: 3, background: '#ff0000' } }).jpeg().toFile(join(dir, 'pl', 'menu.jpg'));
    const result = await capture(
      config(root, { langs: ['pl'], shots: [{ id: 'menu', src: '{lang}/{id}.jpg' }] }),
    );
    const file = result.files[0]!;
    expect(file.path).toBe(join(root, 'showcase-out', 'raw', 'pl', 'menu.png'));
    const meta = await sharp(file.path).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['png', 64, 48]);
  });

  it('honours only and langs like every capture', async () => {
    const { root } = await project();
    await capture(config(root), { only: ['level'] });
    expect(readdirSync(join(root, 'showcase-out', 'raw', 'en'))).toEqual(['level.png']);
    await expect(capture(config(root), { only: ['nope'] })).rejects.toThrow(/Unknown shot id\(s\): nope/);
  });

  it('lists every shot that fails: missing, not an image, too small, a directory', async () => {
    const { root, dir } = await project();
    writeFileSync(join(dir, 'notes.png'), 'not an image');
    await writePng(join(dir, 'tiny.png'), 8, 8);
    mkdirSync(join(dir, 'folder'));
    const bad = config(root, {
      shots: [
        { id: 'missing', src: 'gone.png' },
        { id: 'notes', src: 'notes.png' },
        { id: 'tiny', src: 'tiny.png' },
        { id: 'folder', src: 'folder' },
        { id: 'menu', src: 'menu.png' },
      ],
    });
    const error = await capture(bad).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error?.message).toContain('4 shot(s) failed (1 captured)');
    expect(error?.message).toMatch(/en\/missing: .*gone\.png does not exist/);
    expect(error?.message).toMatch(/en\/notes: .*notes\.png is not an image sharp can read/);
    expect(error?.message).toMatch(/en\/tiny: .*is 8x8: each side must be between 16 and 16384 pixels/);
    expect(error?.message).toMatch(/en\/folder: .*is not a PNG or another supported image|is not a file/);
  });

  it('refuses a symlink that points outside target.dir, to a file or to a folder', async () => {
    const { root, dir } = await project();
    const outside = join(root, 'secret');
    await writePng(join(outside, 'private.png'));
    symlinkSync(join(outside, 'private.png'), join(dir, 'link.png'));
    symlinkSync(outside, join(dir, 'linked-dir'), 'dir');
    const escape = config(root, {
      shots: [
        { id: 'file', src: 'link.png' },
        { id: 'viadir', src: 'linked-dir/private.png' },
        { id: 'menu', src: 'menu.png' },
      ],
    });
    const error = await capture(escape).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error?.message).toContain('2 shot(s) failed (1 captured)');
    expect(error?.message).toMatch(/en\/file: .*outside target\.dir \(a symlink points out of it\)/);
    expect(error?.message).toMatch(/en\/viadir: .*outside target\.dir/);
    expect(existsSync(join(root, 'showcase-out', 'raw', 'en', 'file.png'))).toBe(false);
    expect(existsSync(join(root, 'showcase-out', 'raw', 'en', 'viadir.png'))).toBe(false);
  });

  it('follows a symlink that stays inside target.dir', async () => {
    const { root, dir } = await project();
    symlinkSync(join(dir, 'menu.png'), join(dir, 'alias.png'));
    const result = await capture(config(root, { shots: [{ id: 'alias', src: 'alias.png' }] }));
    expect(result.files).toHaveLength(1);
  });

  it('explains a missing target.dir', async () => {
    const root = tempDir();
    await expect(capture(config(root))).rejects.toThrow(/target\.dir .* does not exist\. Make the images first/);
  });

  it('refuses to overwrite its own source when raw points into target.dir', async () => {
    const { root } = await project();
    const same = config(root, { outputs: { raw: 'shots/{id}.png' }, shots: [{ id: 'menu', src: 'menu.png' }] });
    await expect(capture(same)).rejects.toThrow(/is also a shot's source/);
  });

  it('refuses an output that lands on another shot\'s source, before any copy happens', async () => {
    const { root, dir } = await project();
    const before = readFileSync(join(dir, 'level.png'));
    const swapped = config(root, {
      outputs: { raw: 'shots/{id}.png' },
      shots: [
        { id: 'menu', src: 'level.png' },
        { id: 'level', src: 'menu.png' },
      ],
    });
    const error = await capture(swapped).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error?.message).toContain('2 shot(s) failed (0 captured)');
    expect(readFileSync(join(dir, 'level.png')).equals(before)).toBe(true);
  });

  it('accepts a file whose name starts with two dots', async () => {
    const { root, dir } = await project();
    await writePng(join(dir, '..menu.png'));
    const result = await capture(config(root, { shots: [{ id: 'dots', src: '..menu.png' }] }));
    expect(result.files).toHaveLength(1);
  });

  it('isInside tells ..name from a parent', () => {
    const base = resolve('/work/shots');
    expect(isInside(base, join(base, '..menu.png'))).toBe(true);
    expect(isInside(base, join(base, 'a', '..b'))).toBe(true);
    expect(isInside(base, resolve(base, '..', 'x.png'))).toBe(false);
    expect(isInside(base, resolve(base, '..'))).toBe(false);
    expect(isInside(base, base)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('reads through one handle: a link in the last component is not followed', async () => {
    const { root, dir } = await project();
    const outside = join(root, 'secret.png');
    await writePng(outside);
    symlinkSync(outside, join(dir, 'swapped.png'));
    await expect(readSource(join(dir, 'swapped.png'))).rejects.toThrow(/cannot be opened/);
    await expect(readSource(join(dir, 'menu.png'))).resolves.toBeInstanceOf(Buffer);
    await expect(readSource(dir)).rejects.toThrow(/is not a file/);
  });
});

describe('image mode target.run', () => {
  it('runs first, then captures what it wrote', async () => {
    const { root, dir } = await project();
    const made = config(
      root,
      { shots: [{ id: 'made', src: 'made.png' }] },
      { run: `node ${quote(RUN_FIXTURE)} copy ${quote(join(dir, 'menu.png'))} ${quote(join(dir, 'made.png'))}` },
    );
    expect(existsSync(join(dir, 'made.png'))).toBe(false);
    const result = await capture(made);
    expect(result.files.map(file => file.id)).toEqual(['made']);
  });

  it('fails the capture, with the output tail, when run exits non-zero', async () => {
    const { root } = await project();
    const failing = config(root, {}, { run: `node ${quote(RUN_FIXTURE)} exit 3` });
    await expect(capture(failing)).rejects.toThrow(/exited with code 3\.\nLast output:\nthe generator failed/);
    expect(existsSync(join(root, 'showcase-out'))).toBe(false);
  });

  it('stops a run that outlasts target.runTimeoutMs', async () => {
    const { root } = await project();
    const slow = config(root, {}, { run: `node ${quote(RUN_FIXTURE)} sleep`, runTimeoutMs: 400 });
    await expect(capture(slow)).rejects.toThrow(/did not exit within 400ms \(target\.runTimeoutMs\)/);
  });
});

describe('image mode and the rest of the pipeline', () => {
  it('frames like a url config with a dummy target would, from the same PNGs', async () => {
    const imageRoot = tempDir();
    const dummyRoot = tempDir();
    for (const root of [imageRoot, dummyRoot]) await writePng(join(root, 'shots', 'menu.png'), 640, 400);
    const shared = { name: 'Night Maze', deviceScaleFactor: 1, shots: [{ id: 'menu', title: 'Menu' }] };
    const asImage = resolveConfig({ ...shared, target: { mode: 'image', dir: 'shots' }, shots: [{ id: 'menu', src: 'menu.png', title: 'Menu' }] }, imageRoot);
    // The old way: a url target that is never opened, and raw files put in place by hand.
    const dummy = resolveConfig({ ...shared, target: { mode: 'url', url: 'http://127.0.0.1:9' } }, dummyRoot);
    mkdirSync(join(dummyRoot, 'showcase-out', 'raw', 'en'), { recursive: true });
    writeFileSync(join(dummyRoot, 'showcase-out', 'raw', 'en', 'menu.png'), readFileSync(join(dummyRoot, 'shots', 'menu.png')));

    await capture(asImage);
    const [fromImage] = await frame(asImage);
    const [fromDummy] = await frame(dummy);
    // (640 + 2 x 72 padding) x (400 + 40 title bar + 2 x 72 padding) at DPR 1, in both.
    expect([fromImage?.width, fromImage?.height]).toEqual([784, 584]);
    expect([fromDummy?.width, fromDummy?.height]).toEqual([784, 584]);
    expect(readFileSync(fromImage!.path).equals(readFileSync(fromDummy!.path))).toBe(true);
  });

  it('refuses record with a message about image mode', async () => {
    const { record } = await import('../src/record.js');
    const { root } = await project();
    await expect(record(config(root))).rejects.toThrow(/Nothing to record: clips are recordings of a terminal app and only work with target\.mode "tty"/);
  });
});

describe('image mode, end to end', () => {
  it('`showcase all`, then hero and readme, work on a folder of PNGs', async () => {
    const root = await writeProject();
    const all = await cli(['all'], root);
    expect(all.out).not.toMatch(/FAIL|Error/);
    expect(all.code).toBe(0);
    expect(readdirSync(join(root, 'showcase-out', 'raw', 'en')).sort()).toEqual(['level.png', 'menu.png']);
    expect(readdirSync(join(root, 'assets', 'showcase', 'en')).sort()).toEqual(['level.webp', 'menu.webp']);
    expect(readdirSync(join(root, 'portfolio')).sort()).toContain('menu.webp');
    const hero = await cli(['hero'], root);
    expect(hero.code, hero.out).toBe(0);
    expect(existsSync(join(root, 'assets', 'showcase', 'hero.webp'))).toBe(true);
    const readme = await cli(['readme'], root);
    expect(readme.code).toBe(0);
    expect(readme.out).toContain('assets/showcase/en/menu.webp');
  });
});

describe('image mode without Playwright', () => {
  it('capture never loads Playwright or launches a browser (in process)', async () => {
    const { root } = await project();
    const loaded = vi.fn();
    vi.doMock('playwright', () => {
      loaded();
      throw new Error('playwright must not be loaded in image mode');
    });
    vi.resetModules();
    try {
      const fresh = await import('../src/capture.js');
      const result = await fresh.capture(config(root));
      expect(result.files).toHaveLength(2);
      expect(loaded).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('playwright');
      vi.resetModules();
    }
  });

  describe('the built CLI with `playwright` unresolvable', () => {
    let hide: string;
    beforeAll(() => {
      if (!existsSync(CLI)) throw new Error('dist/cli.js is missing: run `bun run build` first (`bun run test` does).');
      const dir = tempDir('showcase-hide-');
      const hook = join(dir, 'hook.mjs');
      writeFileSync(
        hook,
        `export async function resolve(specifier, context, next) {
  if (/^playwright(-core)?(\\/|$)/.test(specifier)) {
    throw Object.assign(new Error("Cannot find package 'playwright' imported from " + context.parentURL), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
  }
  return next(specifier, context);
}
`,
      );
      hide = join(dir, 'register.mjs');
      writeFileSync(hide, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hook).href)});\n`);
    });

    const showcase = (args: string[], cwd: string) => cli(args, cwd, ['--import', pathToFileURL(hide).href]);

    it('captures; frame is where Playwright is needed and says so', async () => {
      const root = await writeProject();
      const captured = await showcase(['capture'], root);
      expect(captured.out).not.toMatch(/Playwright|ERR_MODULE_NOT_FOUND/);
      expect(captured.code).toBe(0);
      expect(readdirSync(join(root, 'showcase-out', 'raw', 'en')).sort()).toEqual(['level.png', 'menu.png']);

      // The hook is real: the commands that render frames cannot run without Playwright.
      const framed = await showcase(['frame'], root);
      expect(framed.code).toBe(1);
      expect(framed.out).toMatch(/showcase-kit needs Playwright/);
    });
  });
});
