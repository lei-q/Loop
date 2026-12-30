import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const almaRoot = resolve(process.env.LOOP_ALMA_SOURCE || '/private/tmp/loop-v2-git-3172');
const out = resolve(process.env.LOOP_ALMA_BUNDLE_OUT || join(root, 'src-tauri', 'resources', 'alma-server'));
const target = process.env.LOOP_ALMA_TARGET || `${process.platform}-${process.arch}`;
const hostTarget = `${process.platform}-${process.arch}`;
if (target !== hostTarget && !process.env.LOOP_ALMA_NODE) {
  throw new Error(`Alma bundle 目标 ${target} 与构建机 ${hostTarget} 不一致。请提供 LOOP_ALMA_NODE 的目标架构 runtime，禁止静默嵌入宿主架构。`);
}
const targetParts = {
  'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'amd64'],
  'win32-x64': ['windows', 'amd64'],
  'win32-arm64': ['windows', 'arm64'],
  'linux-x64': ['linux', 'amd64'],
  'linux-arm64': ['linux', 'arm64'],
}[target];
if (!targetParts) throw new Error(`不支持的 Alma bundle 目标: ${target}`);
const [targetGoos, targetGoarch] = targetParts;
const targetWindows = targetGoos === 'windows';
const version = JSON.parse(readFileSync(join(almaRoot, 'package.json'), 'utf8')).version;
if (!existsSync(join(almaRoot, 'scripts', 'build-server.ts'))) throw new Error(`不是 Alma 源码树: ${almaRoot}`);

execFileSync('pnpm', ['build:server'], { cwd: almaRoot, stdio: 'inherit' });
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'go'), { recursive: true });
mkdirSync(join(out, 'runtime'), { recursive: true });
mkdirSync(join(out, 'lib'), { recursive: true });
mkdirSync(join(out, 'resources'), { recursive: true });

const goOut = join(out, 'go', targetWindows ? 'alma-server.exe' : 'alma-server');
const goBin = process.env.LOOP_ALMA_GO || 'go';
const goEnv = { ...process.env, GOOS: targetGoos, GOARCH: targetGoarch, CGO_ENABLED: '0' };
execFileSync(goBin, ['build', '-trimpath', `-ldflags=-s -w -X main.buildVersion=${version}`, '-o', goOut, './cmd/alma-server'], { cwd: join(almaRoot, 'server-go'), env: goEnv, stdio: 'inherit' });
const node = process.env.LOOP_ALMA_NODE || process.execPath;
cpSync(node, join(out, 'runtime', targetWindows ? 'node.exe' : 'node'));
cpSync(join(almaRoot, 'bin', 'server.mjs'), join(out, 'lib', 'server.mjs'));
for (const worker of ['messageScan.worker.js','embedding.worker.js','whisper.worker.js','jpegEncoder.worker.js','presentationCompiler.worker.js','presentationRenderer.worker.js','presentationMaterialExtractor.worker.js']) {
  const src = join(almaRoot, 'bin', worker);
  if (existsSync(src)) cpSync(src, join(out, 'lib', worker));
}
if (existsSync(join(almaRoot, 'node_modules'))) cpSync(join(almaRoot, 'node_modules'), join(out, 'lib', 'node_modules'), { recursive: true });
for (const name of ['electron/skills/bundled','bin/alma','electron/tts','electron/chrome-extension']) {
  const src = join(almaRoot, name);
  if (existsSync(src)) cpSync(src, join(out, 'resources', name === 'bin/alma' ? 'cli/alma' : name.replace('electron/','')), { recursive: true });
}
const loopSkills = join(root, 'skills');
if (existsSync(loopSkills)) {
  for (const entry of ['loop-android', 'phone', 'platforms', 'playbooks', 'xhs']) {
    const src = join(loopSkills, entry);
    if (existsSync(src)) cpSync(src, join(out, 'resources', 'bundled-skills', `loop-${entry}`), { recursive: true });
  }
}
const loopSma = join(root, 'sma-mcp', 'plugin');
if (existsSync(loopSma)) cpSync(loopSma, join(out, 'resources', 'loop-sma'), { recursive: true });
writeFileSync(join(out, 'VERSION'), `alma-server ${version}\n`);
execFileSync(process.execPath, [join(root, 'scripts', 'verify-alma-bundle.mjs')], { env: { ...process.env, LOOP_ALMA_BUNDLE: out, LOOP_ALMA_TARGET: target }, stdio: 'inherit' });
console.log(JSON.stringify({ out, version, host: process.platform, node }));
