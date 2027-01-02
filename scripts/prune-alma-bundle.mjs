import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const bundle = resolve(process.env.LOOP_ALMA_BUNDLE || join(root, 'src-tauri', 'resources', 'alma-server'));
const target = process.env.LOOP_ALMA_TARGET || `${process.platform}-${process.arch}`;
const targetParts = {
  'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'x64'],
  'win32-x64': ['win32', 'x64'],
  'win32-arm64': ['win32', 'arm64'],
  'linux-x64': ['linux', 'x64'],
  'linux-arm64': ['linux', 'arm64'],
};
const [platform, arch] = targetParts[target] || [];
if (!platform) throw new Error(`不支持的 Alma bundle 目标: ${target}`);

const removed = { files: 0, bytes: 0 };
function sizeOf(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (stat.isFile()) return stat.size;
  if (stat.isSymbolicLink()) return 0;
  return readdirSync(path).reduce((total, entry) => total + sizeOf(join(path, entry)), 0);
}
function remove(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  removed.files += stat.isFile() ? 1 : 0;
  removed.bytes += sizeOf(path);
  rmSync(path, { recursive: true, force: true });
}
function walk(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) walk(file);
    else if (entry.isFile() && /\.(?:map|pdb)$/i.test(entry.name)) remove(file);
  }
}
function removeChildrenExcept(path, keep) {
  const entries = readdirSync(path, { withFileTypes: true });
  for (const entry of entries) {
    if (!keep.has(entry.name)) remove(join(path, entry.name));
  }
}

const modules = join(bundle, 'lib', 'node_modules');
walk(modules);
for (const metadata of ['.modules.yaml', '.pnpm-workspace-state-v1.json']) remove(join(modules, metadata));

const onnx = join(modules, 'onnxruntime-node', 'bin', 'napi-v3');
if (statSync(onnx, { throwIfNoEntry: false })?.isDirectory()) {
  removeChildrenExcept(onnx, new Set([platform]));
  const archDir = join(onnx, platform);
  if (statSync(archDir, { throwIfNoEntry: false })?.isDirectory()) removeChildrenExcept(archDir, new Set([arch]));
}

const nodePtyPrebuilds = join(modules, 'node-pty', 'prebuilds');
if (statSync(nodePtyPrebuilds, { throwIfNoEntry: false })?.isDirectory()) {
  if (platform === 'linux') remove(nodePtyPrebuilds);
  else removeChildrenExcept(nodePtyPrebuilds, new Set([target]));
}
const conpty = join(modules, 'node-pty', 'third_party', 'conpty');
if (statSync(conpty, { throwIfNoEntry: false })?.isDirectory()) {
  if (platform !== 'win32') remove(conpty);
  else {
    for (const entry of readdirSync(conpty, { withFileTypes: true })) {
      const versionDir = join(conpty, entry.name);
      if (!entry.isDirectory()) remove(versionDir);
      else removeChildrenExcept(versionDir, new Set([`win10-${arch}`]));
    }
  }
}

const scoped = join(modules, '@img');
if (statSync(scoped, { throwIfNoEntry: false })?.isDirectory()) {
  for (const entry of readdirSync(scoped, { withFileTypes: true })) {
    if (entry.name.startsWith('sharp-') && entry.name !== `sharp-${target}`) remove(join(scoped, entry.name));
  }
}
const napi = join(modules, '@napi-rs');
if (statSync(napi, { throwIfNoEntry: false })?.isDirectory()) {
  for (const entry of readdirSync(napi, { withFileTypes: true })) {
    if (entry.name.includes('-darwin-') || entry.name.includes('-win32-') || entry.name.includes('-linux-')) {
      if (!entry.name.endsWith(`-${target}`)) remove(join(napi, entry.name));
    }
  }
}
for (const scope of ['@fugood']) {
  const dir = join(modules, scope);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('node-whisper-') && entry.name !== `node-whisper-${target}`) remove(join(dir, entry.name));
  }
}
for (const prefix of ['sherpa-onnx-', 'sqlite' + '-vec-']) {
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(prefix) && entry.name !== `${prefix}${target}`) remove(join(modules, entry.name));
  }
}

console.log(JSON.stringify({ bundle, target, removed }));
