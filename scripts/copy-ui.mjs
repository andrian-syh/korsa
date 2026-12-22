// Copies the dashboard client next to the compiled server, because tsc only emits .ts files.
// Usage: node scripts/copy-ui.mjs <outDir>   (dist, or dist-test/src for the test build)
import fs from 'node:fs';
import path from 'node:path';

const outDir = process.argv[2];
if (!outDir) {
  console.error('Usage: node scripts/copy-ui.mjs <outDir>');
  process.exit(1);
}
const target = path.join(outDir, 'ui', 'web');
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join('src', 'ui', 'web'), target, { recursive: true });
// The logo has one source file, and the dashboard serves it as its favicon.
fs.copyFileSync(path.join('assets', 'logo.svg'), path.join(target, 'favicon.svg'));
