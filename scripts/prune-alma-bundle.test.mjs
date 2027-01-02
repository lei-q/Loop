import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('./prune-alma-bundle.mjs', import.meta.url));

function file(root, relative) {
  const path = join(root, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'fixture');
}

test('prunes non-target native files and debug metadata while keeping target bindings', () => {
  const bundle = mkdtempSync(join(tmpdir(), 'loop-alma-prune-'));
  try {
    for (const relative of [
      'lib/node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node',
      'lib/node_modules/onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime_binding.node',
      'lib/node_modules/node-pty/prebuilds/darwin-arm64/pty.node',
      'lib/node_modules/node-pty/prebuilds/win32-x64/pty.node',
      'lib/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node',
      'lib/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
      'lib/node_modules/@fugood/node-whisper-darwin-arm64/index.node',
      'lib/node_modules/@fugood/node-whisper-win32-x64/index.node',
      'lib/node_modules/@napi-rs/canvas-darwin-arm64/index.node',
      'lib/node_modules/@napi-rs/canvas-win32-x64/index.node',
      'lib/node_modules/onnxruntime-node/README.md',
      'lib/node_modules/onnxruntime-node/README.md.map',
      'lib/node_modules/.modules.yaml',
    ]) file(bundle, relative);
    execFileSync(process.execPath, [script], {
      cwd: root,
      env: { ...process.env, LOOP_ALMA_BUNDLE: bundle, LOOP_ALMA_TARGET: 'darwin-arm64' },
      stdio: 'pipe',
    });
    assert.ok(existsSync(join(bundle, 'lib/node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node')));
    assert.ok(existsSync(join(bundle, 'lib/node_modules/node-pty/prebuilds/darwin-arm64/pty.node')));
    assert.ok(existsSync(join(bundle, 'lib/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node')));
    assert.equal(existsSync(join(bundle, 'lib/node_modules/onnxruntime-node/bin/napi-v3/win32')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/node-pty/prebuilds/win32-x64')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/@img/sharp-win32-x64')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/@fugood/node-whisper-win32-x64')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/@napi-rs/canvas-win32-x64')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/onnxruntime-node/README.md.map')), false);
    assert.equal(existsSync(join(bundle, 'lib/node_modules/.modules.yaml')), false);
  } finally {
    rmSync(bundle, { recursive: true, force: true });
  }
});
