import { resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ConfigError,
  defineConfig,
  isImageConfig,
  resolveConfig,
  type ImageConfig,
  type ResolvedConfig,
  type ResolvedImageConfig,
} from '../src/index.js';

const minimal = {
  name: 'Night Maze',
  target: { mode: 'image', dir: 'shots' },
  shots: [{ id: 'menu', src: 'menu.png' }],
};

function imageConfig(input: unknown, root = '/work/maze'): ResolvedImageConfig {
  const config: ResolvedConfig = resolveConfig(input, root);
  if (!isImageConfig(config)) throw new Error('expected an image config');
  return config;
}

function issuesOf(input: unknown): string[] {
  try {
    resolveConfig(input, '/work/maze');
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error('expected resolveConfig to throw');
}

describe('image mode config', () => {
  it('fills defaults and resolves dir and cwd against the config root', () => {
    const config = imageConfig(minimal);
    expect(config.target).toEqual({
      mode: 'image',
      dir: resolve('/work/maze', 'shots'),
      run: undefined,
      cwd: resolve('/work/maze'),
      env: undefined,
      runTimeoutMs: 120_000,
    });
    expect(config.shots[0]).toMatchObject({ id: 'menu', src: 'menu.png', title: 'menu', alt: 'Night Maze: menu', delayMs: 0 });
    expect(config.outputs.raw).toBe('showcase-out/raw/{lang}/{id}.png');
    expect(config.deviceScaleFactor).toBe(2);
  });

  it('accepts run, cwd, env, runTimeoutMs, a root and src templates', () => {
    const config = imageConfig(
      {
        ...minimal,
        root: 'game',
        langs: ['en', 'pl'],
        target: { mode: 'image', dir: '../out', run: 'python shots.py', cwd: 'tools', env: { SEED: '1' }, runTimeoutMs: 5000 },
        shots: [{ id: 'menu', src: '{lang}/{id}.png' }],
      },
      '/work/maze',
    );
    expect(config.target).toMatchObject({
      dir: resolve('/work/maze/game', '../out'),
      run: 'python shots.py',
      cwd: resolve('/work/maze/game', 'tools'),
      env: { SEED: '1' },
      runTimeoutMs: 5000,
    });
    expect(config.shots[0]?.src).toBe('{lang}/{id}.png');
  });

  it('keeps the frame, hero, portfolio, readme and browser keys', () => {
    expect(() =>
      resolveConfig(
        {
          ...minimal,
          frame: { style: 'minimal' },
          hero: { tagline: 'Lost in the dark' },
          browser: { channel: 'chrome' },
          outputs: { readme: 'img/{id}.png' },
        },
        '/work/maze',
      ),
    ).not.toThrow();
  });

  it('rejects the web only keys with a message for image mode', () => {
    const issues = issuesOf({
      ...minimal,
      viewport: { width: 800, height: 600 },
      colorScheme: 'light',
      css: 'body{}',
      ready: '#app',
      setup: () => {},
      timeouts: { shotMs: 1 },
    });
    expect(issues).toHaveLength(6);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^config\.viewport: not used in image mode/),
        expect.stringMatching(/^config\.colorScheme: not used in image mode/),
        expect.stringMatching(/^config\.css: not used in image mode/),
        expect.stringMatching(/^config\.ready: not used in image mode/),
        expect.stringMatching(/^config\.setup: not used in image mode/),
        expect.stringMatching(/^config\.timeouts: not used in image mode/),
      ]),
    );
  });

  it('refuses freeze: the images already exist, so there is no page to freeze', () => {
    expect(issuesOf({ ...minimal, freeze: { time: 0, network: 'local-only' } })).toEqual([
      'config.freeze: not used in image mode (nothing is rendered; freeze the app inside target.run instead)',
    ]);
  });

  it('refuses clips and the terminal look, with the reason', () => {
    expect(issuesOf({ ...minimal, terminal: {} })).toEqual(['config.terminal: only used in tty mode']);
    expect(issuesOf({ ...minimal, clips: [] })).toEqual([
      'config.clips: clips are recordings of a terminal app and only work with target.mode "tty"',
    ]);
    expect(issuesOf({ ...minimal, outputs: { clips: 'x/{id}.{ext}' } })).toEqual([
      'outputs.clips: clips are recordings of a terminal app and only work with target.mode "tty"',
    ]);
  });

  it('refuses target keys of the other modes', () => {
    const issues = issuesOf({
      ...minimal,
      target: { mode: 'image', dir: 'shots', url: 'http://x', start: 'dev', cdpUrl: 'x', command: 'x', readyTimeoutMs: 1 },
    });
    expect(issues).toHaveLength(5);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^target\.url: not used in image mode/),
        expect.stringMatching(/^target\.start: not used in image mode/),
        expect.stringMatching(/^target\.cdpUrl: not used in image mode/),
        'target.command: only used in tty mode',
        expect.stringMatching(/^target\.readyTimeoutMs: not used in image mode/),
      ]),
    );
  });

  it('refuses shot keys of the other modes', () => {
    const issues = issuesOf({
      ...minimal,
      shots: [{ id: 'a', src: 'a.png', nav: '/x', waitFor: '#x', delayMs: 5, keys: '{Tab}', restart: true }],
    });
    expect(issues).toHaveLength(5);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^shots\[0\]\.nav: not used in image mode/),
        expect.stringMatching(/^shots\[0\]\.waitFor: not used in image mode/),
        expect.stringMatching(/^shots\[0\]\.delayMs: not used in image mode/),
        'shots[0].keys: only used in tty mode',
        'shots[0].restart: only used in tty mode',
      ]),
    );
  });

  it('requires dir and a src for every shot', () => {
    expect(issuesOf({ ...minimal, target: { mode: 'image' }, shots: [{ id: 'menu' }] })).toEqual([
      'shots[0].src: is required',
      'target.dir: is required',
    ]);
  });

  it('refuses a src that is absolute or has a .. segment, however it is spelled', () => {
    const srcs = ['/etc/passwd', 'C:\\Windows\\x.png', '\\\\server\\share\\x.png', '../x.png', 'a/../../x.png', 'a\\..\\x.png', 'a/..'];
    for (const src of srcs) {
      const issues = issuesOf({ ...minimal, shots: [{ id: 'a', src }] });
      expect(issues, src).toHaveLength(1);
      expect(issues[0], src).toMatch(/^shots\[0\]\.src: must (be relative to|stay inside) target\.dir/);
    }
    expect(() => resolveConfig({ ...minimal, shots: [{ id: 'a', src: 'a/b..c/x.png' }] }, '/work/maze')).not.toThrow();
  });

  it('checks the src template tokens', () => {
    expect(issuesOf({ ...minimal, shots: [{ id: 'a', src: '{nope}.png' }] })).toEqual([
      'shots[0].src: unknown token {nope} (allowed: {lang}, {id}, {slug})',
    ]);
  });

  it('says image mode is the only one with dir, run and src', () => {
    expect(issuesOf({ name: 'A', target: { mode: 'url', url: 'http://x', dir: 'a', run: 'b' }, shots: [{ id: 'a' }] })).toEqual([
      'target.dir: only used in image mode',
      'target.run: only used in image mode',
    ]);
    expect(issuesOf({ name: 'A', target: { mode: 'tty', command: 'x', runTimeoutMs: 1 }, shots: [{ id: 'a', src: 'x.png' }] })).toEqual([
      'shots[0].src: only used in image mode',
      'target.runTimeoutMs: only used in image mode',
    ]);
  });

  it('refuses the browser frame style with a {url} address, as cdp does', () => {
    expect(issuesOf({ ...minimal, frame: { style: 'browser' } })).toEqual([
      'frame.address: cannot use {url} in image mode, where there is no page: write the address',
    ]);
    expect(() => resolveConfig({ ...minimal, frame: { style: 'browser', address: 'night-maze.game' } }, '/work/maze')).not.toThrow();
  });

  it('types defineConfig by mode', () => {
    const config = defineConfig({ name: 'A', target: { mode: 'image', dir: 'shots' }, shots: [{ id: 'a', src: 'a.png' }] });
    expectTypeOf(config).toEqualTypeOf<ImageConfig>();
  });
});
