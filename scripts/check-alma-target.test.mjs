import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'scripts', 'build-alma-bundle.mjs');

// A cross-architecture build must fail closed before pnpm/go work starts when
// target native modules were not supplied. This protects release artifacts
// from silently embedding the runner's better-sqlite3/node-pty binaries.
assert.throws(
  () => execFileSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, LOOP_ALMA_TARGET: 'darwin-x64' },
    stdio: 'pipe',
  }),
  /LOOP_ALMA_NODE_MODULES/,
);
console.log('cross-target Alma bundle gate passed');
