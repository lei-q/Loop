import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runBuildScript } from './build-shell.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const dev = () => import('./dev.mjs');

test('Windows builds can use Git with only git.exe on PATH', { skip: process.platform !== 'win32' }, t => {
  const git = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0];
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  process.env.PATH = dirname(git);
  runBuildScript('-c', 'command -v cp >/dev/null && test "$(dirname "$1")" = "folder with spaces"', 'sh', 'folder with spaces/file');
});

test('Tauri launcher forwards build arguments to the installed CLI', () => {
  const help = execFileSync(process.execPath, ['scripts/tauri-dev.mjs', 'build', '--help'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
  });
  assert.match(help, /--bundles/);
});

test('pnpm dev uses the compatibility launcher', () => {
  assert.equal(pkg.scripts.dev, 'node scripts/dev.mjs');
});

test('default stays on 1420; blocked ports fall back for the browser only', async () => {
  const { choosePort } = await dev();
  assert.equal(await choosePort([], {}, async () => true), 1420);
  assert.equal(await choosePort([], {}, async p => p !== 1420), 5173);
  assert.equal(await choosePort([], {}, async p => p === 5174), 5174);
  assert.equal(await choosePort([], {}, async p => p === 0), 0);
  await assert.rejects(choosePort([], {}, async () => false), /port/i);
});

test('explicit ports, strict mode and Tauri never silently switch', async () => {
  const { choosePort } = await dev();
  const unexpected = () => assert.fail('should defer to strict Vite binding');
  for (const args of [['--port', '1420'], ['--port=5174'], ['--strictPort']]) {
    assert.equal(await choosePort(args, {}, unexpected), undefined);
  }
  for (const env of [{ TAURI_ENV_PLATFORM: 'windows' }, { TAURI_DEV_HOST: 'localhost' }]) {
    assert.equal(await choosePort([], env, unexpected), undefined);
  }
});

test('Windows hash path maps to the same sources and pnpm Vite without a fixed drive', async t => {
  const { devRoot } = await dev();
  const fs = await import('node:fs');
  const root = fs.realpathSync.native(new URL('../', import.meta.url));
  assert.equal(devRoot('C:\\normal').root, 'C:\\normal');
  if (process.platform !== 'win32' || !root.includes('#')) return;
  const mapped = devRoot(root);
  t.after(() => mapped.close());
  assert.ok(!mapped.root.includes('#'));
  for (const path of ['src/main.tsx', 'node_modules/vite/bin/vite.js']) {
    assert.equal(fs.realpathSync.native(`${mapped.root}/${path}`), fs.realpathSync.native(`${root}/${path}`));
  }
});
