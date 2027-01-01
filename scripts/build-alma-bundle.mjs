import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const almaRoot = resolve(process.env.LOOP_ALMA_SOURCE || '/private/tmp/loop-v2-git-3172');
const out = resolve(process.env.LOOP_ALMA_BUNDLE_OUT || join(root, 'src-tauri', 'resources', 'alma-server'));
const target = process.env.LOOP_ALMA_TARGET || `${process.platform}-${process.arch}`;
const hostTarget = `${process.platform}-${process.arch}`;
if (target !== hostTarget && !process.env.LOOP_ALMA_NODE_MODULES) {
  throw new Error(`Alma bundle 目标 ${target} 与构建机 ${hostTarget} 不一致。请提供目标架构 LOOP_ALMA_NODE_MODULES（必须包含 better-sqlite3、node-pty、sqlite-vec、@napi-rs/canvas 及目标平台的 whisper native 包），禁止静默嵌入宿主 native modules。`);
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
function checkTargetModules(dir) {
  const required = [
    ['better-sqlite3', 'build/Release/better_sqlite3.node'],
    ['node-pty', `prebuilds/${target === 'darwin-arm64' ? 'darwin-arm64' : target === 'darwin-x64' ? 'darwin-x64' : target === 'win32-arm64' ? 'win32-arm64' : target === 'win32-x64' ? 'win32-x64' : ''}/pty.node`],
    ['onnxruntime-node', `bin/napi-v3/${targetGoos === 'windows' ? 'win32' : targetGoos}/${targetGoarch === 'amd64' ? 'x64' : targetGoarch}/onnxruntime_binding.node`],
  ];
  const missing = required.filter(([pkg, relative]) => !relative || !existsSync(join(dir, pkg, relative)));
  if (missing.length) {
    throw new Error(`Alma 目标 native modules 不完整 (${target}): ${missing.map(([pkg, relative]) => `${pkg}/${relative}`).join(', ')}`);
  }
}

async function targetNode() {
  if (process.env.LOOP_ALMA_NODE) return process.env.LOOP_ALMA_NODE;
  if (target === hostTarget) return process.execPath;
  const version = process.env.LOOP_ALMA_NODE_VERSION || '22.23.4';
  const osName = targetGoos === 'darwin' ? 'darwin' : targetGoos === 'windows' ? 'win' : 'linux';
  const archName = targetGoarch === 'amd64' ? 'x64' : 'arm64';
  const base = `node-v${version}-${osName}-${archName}`;
  const archive = `${base}.${targetWindows ? 'zip' : 'tar.gz'}`;
  const cache = join(root, 'target', 'alma-node', base);
  const nodePath = join(cache, targetWindows ? 'node.exe' : 'bin', targetWindows ? '' : 'node');
  if (existsSync(nodePath)) return nodePath;
  mkdirSync(cache, { recursive: true });
  const download = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Node runtime 下载失败 ${response.status}: ${url}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const sumText = (await download(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`)).toString('utf8');
  const expected = sumText.split(/\r?\n/).find(line => line.endsWith(`  ${archive}`) || line.endsWith(` *${archive}`))?.split(/\s+/)[0];
  if (!expected) throw new Error(`Node release 缺少目标归档 ${archive}`);
  const bytes = await download(`https://nodejs.org/dist/v${version}/${archive}`);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`Node runtime SHA-256 校验失败: ${archive}`);
  const temp = mkdtempSync(join(tmpdir(), 'loop-alma-node-'));
  try {
    const archivePath = join(temp, archive);
    writeFileSync(archivePath, bytes);
    if (targetWindows) {
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${temp.replaceAll("'", "''")}' -Force`]);
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', temp]);
    }
    const extracted = join(temp, base, targetWindows ? 'node.exe' : 'bin/node');
    if (!existsSync(extracted)) throw new Error(`Node 归档没有目标 runtime: ${archive}`);
    cpSync(extracted, nodePath);
    chmodSync(nodePath, 0o755);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return nodePath;
}
const version = JSON.parse(readFileSync(join(almaRoot, 'package.json'), 'utf8')).version;
if (!existsSync(join(almaRoot, 'scripts', 'build-server.ts'))) throw new Error(`不是 Alma 源码树: ${almaRoot}`);

// The server build uses Alma's devDependency `tsx`. The native-module staging
// install below is production-only and intentionally cannot provide it.
execFileSync('pnpm', ['install', '--frozen-lockfile'], {
  cwd: almaRoot,
  shell: process.platform === 'win32',
  stdio: 'inherit',
});
execFileSync('pnpm', ['build:server'], {
  cwd: almaRoot,
  shell: process.platform === 'win32',
  stdio: 'inherit',
});
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'go'), { recursive: true });
mkdirSync(join(out, 'runtime'), { recursive: true });
mkdirSync(join(out, 'lib'), { recursive: true });
mkdirSync(join(out, 'resources'), { recursive: true });

const goOut = join(out, 'go', targetWindows ? 'alma-server.exe' : 'alma-server');
const goBin = process.env.LOOP_ALMA_GO || 'go';
const goEnv = { ...process.env, GOOS: targetGoos, GOARCH: targetGoarch, CGO_ENABLED: '0' };
execFileSync(goBin, ['build', '-trimpath', `-ldflags=-s -w -X main.buildVersion=${version}`, '-o', goOut, './cmd/alma-server'], { cwd: join(almaRoot, 'server-go'), env: goEnv, stdio: 'inherit' });
const node = await targetNode();
cpSync(node, join(out, 'runtime', targetWindows ? 'node.exe' : 'node'));
cpSync(join(almaRoot, 'bin', 'server.mjs'), join(out, 'lib', 'server.mjs'));
for (const worker of ['messageScan.worker.js','embedding.worker.js','whisper.worker.js','jpegEncoder.worker.js','presentationCompiler.worker.js','presentationRenderer.worker.js','presentationMaterialExtractor.worker.js']) {
  const src = join(almaRoot, 'bin', worker);
  if (existsSync(src)) cpSync(src, join(out, 'lib', worker));
}
const modules = process.env.LOOP_ALMA_NODE_MODULES || join(almaRoot, 'node_modules');
if (target !== hostTarget) checkTargetModules(modules);
if (existsSync(modules)) cpSync(modules, join(out, 'lib', 'node_modules'), { recursive: true, verbatimSymlinks: true });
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
  const phoneExecution = join(loopSkills, 'conversation', 'execution', 'phone-execution');
  if (existsSync(phoneExecution)) cpSync(phoneExecution, join(out, 'resources', 'bundled-skills', 'loop-phone-execution'), { recursive: true });
}
const loopSma = join(root, 'sma-mcp', 'plugin');
if (existsSync(loopSma)) cpSync(loopSma, join(out, 'resources', 'loop-sma'), { recursive: true });
writeFileSync(join(out, 'VERSION'), `alma-server ${version}\n`);
execFileSync(process.execPath, [join(root, 'scripts', 'verify-alma-bundle.mjs')], { env: { ...process.env, LOOP_ALMA_BUNDLE: out, LOOP_ALMA_TARGET: target }, stdio: 'inherit' });
console.log(JSON.stringify({ out, version, host: process.platform, node }));
