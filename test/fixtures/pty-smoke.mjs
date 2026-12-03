// Smoke test for the official `node-pty` variant, run by the `node-pty` CI leg against the BUILT package under
// plain Node: `node test/fixtures/pty-smoke.mjs`. The vitest suite cannot cover it, because vite resolves the
// engine's dynamic import of `@lydell/node-pty` itself and fails differently than Node does when it is absent.
//
// The leg removes `@lydell/node-pty` and installs `node-pty`, so a pass proves the fallback in `loadPty` works
// and that a real shot comes out of the official package.
import { existsSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, resolveConfig } from '../../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let lydell = true;
try {
  require.resolve('@lydell/node-pty');
} catch {
  lydell = false;
}
if (lydell) throw new Error('@lydell/node-pty is installed, so this run would not test the official node-pty.');
require.resolve('node-pty');

const root = mkdtempSync(join(tmpdir(), 'showcase-pty-'));
const config = resolveConfig(
  {
    name: 'Fixture TUI',
    target: { mode: 'tty', command: [process.execPath, resolve(here, 'tui.mjs')], cols: 80, rows: 24 },
    ready: 'fixture-tui · services',
    deviceScaleFactor: 1,
    shots: [
      { id: 'services', title: 'Services' },
      { id: 'details', keys: '{Tab}', waitFor: 'name: api-gateway' },
    ],
  },
  root,
);
const { files } = await capture(config);
if (files.length !== 2 || !files.every(file => existsSync(file.path))) throw new Error('expected two shots on disk');
console.log(`node-pty smoke ok: ${files.map(file => file.id).join(', ')}`);
