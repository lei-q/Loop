import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const bundle = resolve(process.env.LOOP_ALMA_BUNDLE || join(root, 'src-tauri', 'resources', 'alma-server'));
const target = process.env.LOOP_ALMA_TARGET || `${process.platform}-${process.arch}`;
const targetWindows = target.startsWith('win32-');
const required = [
  join('go', targetWindows ? 'alma-server.exe' : 'alma-server'),
  join('runtime', targetWindows ? 'node.exe' : 'node'),
  join('lib', 'server.mjs'),
  'VERSION',
];
for (const relative of required) {
  const file = join(bundle, relative);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Alma bundle 缺少 ${relative}: ${bundle}`);
}
for (const relative of ['resources/bundled-skills/loop-loop-android', 'resources/bundled-skills/loop-phone-execution', 'resources/loop-sma']) {
  if (!existsSync(join(bundle, relative))) throw new Error(`LOOP domain resources 缺少 ${relative}: ${bundle}`);
}
const modules = join(bundle, 'lib', 'node_modules');
if (!existsSync(modules) || !statSync(modules).isDirectory()) {
  throw new Error(`Alma bundle 缺少 lib/node_modules: ${bundle}`);
}
const nativePackages = ['better-sqlite3', 'node-pty', 'onnxruntime-node', 'sharp', '@fugood/whisper.node'];
// sharp may load its platform implementation through the package's vendor
// layout without exposing a top-level .node file. The bundle build already
// validates the three hard native dependencies below by exact target path.
const binaryRequiredPackages = ['better-sqlite3', 'node-pty', 'onnxruntime-node', '@fugood/whisper.node'];
for (const packageName of binaryRequiredPackages) {
  const packageDir = join(modules, packageName);
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    throw new Error(`Alma bundle 缺少 native package ${packageName}: ${packageDir}`);
  }
}
function hasNativeBinary(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.node')) return true;
    if (entry.isDirectory() && hasNativeBinary(file)) return true;
  }
  return false;
}
for (const packageName of binaryRequiredPackages) {
  const packageDir = join(modules, packageName);
  if (!hasNativeBinary(packageDir)) throw new Error(`Alma bundle native package 缺少 .node 模块 ${packageName}: ${packageDir}`);
}
const version = readFileSync(join(bundle, 'VERSION'), 'utf8');
if (!/^alma-server\s+\S+/.test(version)) throw new Error(`Alma bundle VERSION 无效: ${version}`);
// Tauri rejects missing resources while walking this directory. Catch broken
// or escaping symlinks here (e.g. node_modules/.bin links left behind by a
// relocated copy) so the failure names the offending link.
const bundleRoot = realpathSync(bundle);
function checkLinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (!existsSync(file)) throw new Error(`Alma bundle 含失效符号链接: ${relative(bundleRoot, file)} -> ${readlinkSync(file)}`);
      const target = relative(bundleRoot, realpathSync(file));
      if (!target || target.startsWith('..') || isAbsolute(target)) throw new Error(`Alma bundle 符号链接指向目录外: ${relative(bundleRoot, file)} -> ${readlinkSync(file)}`);
    } else if (entry.isDirectory()) {
      checkLinks(file);
    }
  }
}
checkLinks(bundleRoot);
console.log(JSON.stringify({ bundle, target, version: version.trim(), ok: true }));
