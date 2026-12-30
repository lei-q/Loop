import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
const version = readFileSync(join(bundle, 'VERSION'), 'utf8');
if (!/^alma-server\s+\S+/.test(version)) throw new Error(`Alma bundle VERSION 无效: ${version}`);
console.log(JSON.stringify({ bundle, target, version: version.trim(), ok: true }));
