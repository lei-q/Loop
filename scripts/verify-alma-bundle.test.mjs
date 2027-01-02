import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('./verify-alma-bundle.mjs', import.meta.url));

function fixture(withModules = true) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-alma-bundle-'));
  for (const path of ['go', 'runtime', 'lib', 'resources/bundled-skills/loop-loop-android', 'resources/bundled-skills/loop-phone-execution', 'resources/loop-sma']) mkdirSync(join(dir, path), { recursive: true });
  writeFileSync(join(dir, 'go', 'alma-server'), '');
  writeFileSync(join(dir, 'runtime', 'node'), '');
  writeFileSync(join(dir, 'lib', 'server.mjs'), '');
  writeFileSync(join(dir, 'VERSION'), 'alma-server 0.4.3172\n');
  if (withModules) {
    for (const file of [
      'better-sqlite3/build/Release/better_sqlite3.node',
      'node-pty/prebuilds/darwin-arm64/pty.node',
      'onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node',
      'sharp/package.json',
      '@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node',
      '@fugood/whisper.node/package.json',
      '@fugood/node-whisper-darwin-arm64/index.node',
      '@fugood/node-whisper-darwin-x64/index.node',
    ]) {
      const path = join(dir, 'lib/node_modules', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
    }
  }
  return dir;
}

test('bundle verifier accepts required runtime and native modules', () => {
  const dir = fixture();
  try {
    const output = execFileSync(process.execPath, [script], { cwd: root, env: { ...process.env, LOOP_ALMA_BUNDLE: dir, LOOP_ALMA_TARGET: 'darwin-arm64' }, encoding: 'utf8' });
    assert.match(output, /\"ok\":true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const binding of ['@img/sharp-darwin-arm64', '@fugood/node-whisper-darwin-arm64']) {
  test('bundle verifier requires the target binding for ' + binding, t => {
    const dir = fixture();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    rmSync(join(dir, 'lib/node_modules', binding), { recursive: true });
    assert.throws(() => execFileSync(process.execPath, [script], {
      cwd: root, env: { ...process.env, LOOP_ALMA_BUNDLE: dir, LOOP_ALMA_TARGET: 'darwin-arm64' }, stdio: 'pipe',
    }), error => error.stderr.toString().includes(binding));
  });
}

test('bundle verifier rejects missing native modules', () => {
  const dir = fixture(false);
  try {
    assert.throws(() => execFileSync(process.execPath, [script], { cwd: root, env: { ...process.env, LOOP_ALMA_BUNDLE: dir, LOOP_ALMA_TARGET: 'darwin-arm64' }, stdio: 'pipe' }), /lib\/node_modules/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
