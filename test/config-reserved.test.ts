import { describe, expect, it } from 'vitest';
import { ConfigError, resolveConfig } from '../src/index.js';

// Names kept for a later version: a config that sets one is refused with its own message, so the name can gain its
// meaning in a minor release without a config that set it by mistake changing behavior.
const RESERVED = 'reserved for a later version of showcase-kit and not supported yet';

function issuesOf(input: unknown): string[] {
  try {
    resolveConfig(input, '/work/app');
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error('expected resolveConfig to throw');
}

const web = { name: 'App', target: { mode: 'url', url: 'http://localhost:3000' } };

describe('reserved config names', () => {
  it('refuses freeze.sessionStorage and freeze.locale', () => {
    expect(issuesOf({ ...web, shots: [{ id: 'home' }], freeze: { sessionStorage: { a: '1' }, locale: 'en-US' } })).toEqual([
      `freeze.sessionStorage: ${RESERVED}`,
      `freeze.locale: ${RESERVED}`,
    ]);
  });

  it('refuses a per-shot viewport, colorScheme and target in url and cdp mode', () => {
    const shots = [{ id: 'home', viewport: { width: 400, height: 800 }, colorScheme: 'dark', target: { mode: 'url' } }];
    const expected = [`shots[0].viewport: ${RESERVED}`, `shots[0].colorScheme: ${RESERVED}`, `shots[0].target: ${RESERVED}`];
    expect(issuesOf({ ...web, shots })).toEqual(expected);
    expect(issuesOf({ name: 'App', target: { mode: 'cdp' }, shots })).toEqual(expected);
  });

  it('refuses a per-shot target in tty and image mode too', () => {
    expect(issuesOf({ name: 'App', target: { mode: 'tty', command: 'top' }, shots: [{ id: 'a', target: {} }] })).toEqual([
      `shots[0].target: ${RESERVED}`,
    ]);
    expect(
      issuesOf({ name: 'App', target: { mode: 'image', dir: 'shots' }, shots: [{ id: 'a', src: 'a.png', target: {} }] }),
    ).toEqual([`shots[0].target: ${RESERVED}`]);
  });

  it('says a per-shot viewport and colorScheme have no meaning in tty and image mode, instead of reserved', () => {
    const tty = issuesOf({ name: 'App', target: { mode: 'tty', command: 'top' }, shots: [{ id: 'a', viewport: {}, colorScheme: 'dark' }] });
    expect(tty).toEqual([
      expect.stringMatching(/^shots\[0\]\.viewport: not used in tty mode/),
      'shots[0].colorScheme: not used in tty mode (set terminal.theme)',
    ]);
    const image = issuesOf({
      name: 'App',
      target: { mode: 'image', dir: 'shots' },
      shots: [{ id: 'a', src: 'a.png', viewport: {}, colorScheme: 'dark' }],
    });
    expect(image).toEqual([expect.stringMatching(/^shots\[0\]\.viewport: not used in image mode/), expect.stringMatching(/^shots\[0\]\.colorScheme: not used in image mode/)]);
  });
});
