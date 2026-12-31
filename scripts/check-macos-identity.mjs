import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const plistPath = resolve(process.env.LOOP_MACOS_INFO_PLIST || join(root, 'src-tauri', 'Info.plist'));
const helperPath = process.env.LOOP_MACOS_COMPUTER_USE_APP
  ? resolve(process.env.LOOP_MACOS_COMPUTER_USE_APP, 'Contents', 'Info.plist')
  : null;

function plistValue(text, key) {
  const match = text.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  return match?.[1] ?? null;
}

function check(path, expected, label) {
  if (!existsSync(path)) throw new Error(`${label} plist 不存在: ${path}`);
  const text = readFileSync(path, 'utf8');
  for (const [key, value] of Object.entries(expected)) {
    if (plistValue(text, key) !== value) {
      throw new Error(`${label} ${key} 必须是 ${value}，实际是 ${plistValue(text, key) ?? '(缺失)'}`);
    }
  }
}

check(plistPath, {
  CFBundleName: 'Loop',
  CFBundleDisplayName: 'Loop',
}, 'Loop 主应用');

if (helperPath) {
  check(helperPath, {
    CFBundleIdentifier: 'com.loop.desktop.computer-use',
    CFBundleName: 'Loop Computer Use',
    CFBundleDisplayName: 'Loop Computer Use',
  }, 'Loop computer-use helper');
}

console.log(JSON.stringify({ ok: true, app: plistPath, helper: helperPath }));
