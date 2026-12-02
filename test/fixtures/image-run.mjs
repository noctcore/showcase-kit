// A stand-in for the tool that makes screenshots in image mode: `copy <from> <to>`, `exit <code>` or `sleep`.
import { copyFileSync } from 'node:fs';

const [action, a, b] = process.argv.slice(2);
if (action === 'copy') {
  copyFileSync(a, b);
} else if (action === 'exit') {
  console.error('the generator failed');
  process.exit(Number(a));
} else if (action === 'sleep') {
  setTimeout(() => {}, 60_000);
}
