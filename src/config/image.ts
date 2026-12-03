import { isAbsolute, posix, resolve, win32 } from 'node:path';
import type { ResolvedImageShot, ResolvedImageTarget } from './types.js';
import {
  checkKeys,
  num,
  pathTemplate,
  resolveShotList,
  str,
  stringRecord,
  type Issues,
  type Obj,
} from './validate.js';

const NOT_IN_IMAGE_MODE = 'not used in image mode';

/** Top-level keys that make no sense when the images already exist. */
export const IMAGE_REJECTED_KEYS: Readonly<Record<string, string>> = {
  viewport: `${NOT_IN_IMAGE_MODE} (the image size is the file's size; set deviceScaleFactor to say how many pixels make a CSS pixel)`,
  colorScheme: `${NOT_IN_IMAGE_MODE} (nothing is rendered)`,
  css: `${NOT_IN_IMAGE_MODE} (nothing is rendered)`,
  freeze: `${NOT_IN_IMAGE_MODE} (nothing is rendered; freeze the app inside target.run instead)`,
  ready: `${NOT_IN_IMAGE_MODE} (there is no page to wait for)`,
  setup: `${NOT_IN_IMAGE_MODE} (there is no app session; use target.run to produce the images)`,
  timeouts: `${NOT_IN_IMAGE_MODE} (nothing waits; target.runTimeoutMs bounds target.run)`,
  terminal: 'only used in tty mode',
  clips: 'clips are recordings of a terminal app and only work with target.mode "tty"',
};

/** Target keys of the other modes, for "wrong mode" messages in image mode. */
export const IMAGE_TARGET_ELSEWHERE: Readonly<Record<string, string>> = Object.fromEntries([
  ...['url', 'start', 'reuseExisting', 'readyTimeoutMs', 'waitUntil'].map(key => [key, `${NOT_IN_IMAGE_MODE} (target.run makes the images)`]),
  ...['cdpUrl', 'pageMatch'].map(key => [key, NOT_IN_IMAGE_MODE]),
  ...['command', 'inheritEnv', 'cols', 'rows', 'quitKey', 'inputDelayMs'].map(key => [key, 'only used in tty mode']),
]);

/** Target keys of image mode, for url, cdp and tty configs that set them. */
export const IMAGE_TARGET_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
  ['dir', 'run', 'runTimeoutMs'].map(key => [key, 'only used in image mode']),
);

/** Shot keys of image mode, for the other modes. */
export const IMAGE_SHOT_KEYS: Readonly<Record<string, string>> = { src: 'only used in image mode' };

const IMAGE_SHOT_ELSEWHERE: Readonly<Record<string, string>> = {
  waitFor: `${NOT_IN_IMAGE_MODE} (the shot is the file at src)`,
  delayMs: `${NOT_IN_IMAGE_MODE} (nothing is rendered)`,
  nav: `${NOT_IN_IMAGE_MODE} (the shot is the file at src)`,
  keys: 'only used in tty mode',
  restart: 'only used in tty mode',
  // A per-shot viewport and color scheme are reserved for web shots; in image mode they have no meaning.
  viewport: IMAGE_REJECTED_KEYS.viewport ?? '',
  colorScheme: IMAGE_REJECTED_KEYS.colorScheme ?? '',
};

export function resolveImageTarget(issues: Issues, value: Obj, rootDir: string): ResolvedImageTarget {
  checkKeys(
    issues,
    'target',
    value,
    ['mode', 'dir', 'run', 'cwd', 'env', 'runTimeoutMs'],
    IMAGE_TARGET_ELSEWHERE,
  );
  const dir = str(issues, 'target.dir', value.dir, true);
  const run = str(issues, 'target.run', value.run);
  const cwd = str(issues, 'target.cwd', value.cwd);
  return {
    mode: 'image',
    dir: resolve(rootDir, dir),
    run,
    cwd: cwd === undefined ? rootDir : resolve(rootDir, cwd),
    env: stringRecord(issues, 'target.env', value.env),
    runTimeoutMs: num(issues, 'target.runTimeoutMs', value.runTimeoutMs, 120_000, { min: 1, integer: true }),
  };
}

/** Why a `src` may not be used, or undefined when it stays inside `target.dir` by its spelling. */
function srcProblem(src: string): string | undefined {
  if (isAbsolute(src) || posix.isAbsolute(src) || win32.isAbsolute(src)) {
    return `must be relative to target.dir, got the absolute path "${src}"`;
  }
  if (src.split(/[\\/]/).includes('..')) return `must stay inside target.dir: "${src}" has a ".." segment`;
  return undefined;
}

export function resolveImageShots(issues: Issues, value: unknown, name: string): ResolvedImageShot[] {
  return resolveShotList(issues, value, {
    name,
    allowed: ['src'],
    common: ['id', 'title', 'caption', 'alt'],
    elsewhere: IMAGE_SHOT_ELSEWHERE,
    extra: (entry, path) => {
      const src = str(issues, `${path}.src`, entry.src, true);
      if (src !== '') {
        const problem = srcProblem(src);
        if (problem !== undefined) issues.add(`${path}.src`, problem);
        else pathTemplate(issues, `${path}.src`, src, src, { allowed: ['lang', 'id', 'slug'], required: [] });
      }
      return { src };
    },
  });
}
