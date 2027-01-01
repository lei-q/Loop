import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const almaRoot = resolve(process.env.LOOP_ALMA_SOURCE || '/private/tmp/loop-v2-git-3172');
const out = resolve(process.env.LOOP_ALMA_NODE_MODULES || join(root, 'target', 'alma-native-modules'));
const target = process.env.LOOP_ALMA_TARGET || `${process.platform}-${process.arch}`;
const platforms = {
  'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'x64'],
  'win32-x64': ['win32', 'x64'],
  'win32-arm64': ['win32', 'arm64'],
  'linux-x64': ['linux', 'x64'],
  'linux-arm64': ['linux', 'arm64'],
};
const [platform, arch] = platforms[target] || [];
if (!platform) throw new Error(`不支持的 Alma native target: ${target}`);
const nodeVersion = (process.env.LOOP_ALMA_NODE_VERSION || '22.23.4').replace(/^v/, '');
for (const file of ['package.json', 'pnpm-lock.yaml']) {
  if (!existsSync(join(almaRoot, file))) throw new Error(`Alma 源码缺少 ${file}`);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const staging = join(out, '..', `alma-native-${target}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
const packageJson = JSON.parse(readFileSync(join(almaRoot, 'package.json'), 'utf8'));
// The Alma root lifecycle scripts reference the full checkout (patch-package,
// fix-node-pty.mjs). The staging directory intentionally contains only the
// dependency manifest, so remove root-only hooks while retaining dependency
// install scripts that produce target native binaries.
delete packageJson.scripts?.postinstall;
delete packageJson.scripts?.prepare;
packageJson.pnpm = {
  ...(packageJson.pnpm || {}),
  supportedArchitectures: {
    ...(packageJson.pnpm?.supportedArchitectures || {}),
    os: [platform],
    cpu: [arch],
  },
  onlyBuiltDependencies: [
    ...(packageJson.pnpm?.onlyBuiltDependencies || []).filter(
      (name) => !["bufferutil", "utf-8-validate"].includes(name),
    ),
    "better-sqlite3",
    "node-pty",
    "onnxruntime-node",
    "sharp",
    "@fugood/whisper.node",
  ],
  // These optional websocket accelerators have no target ARM64 prebuild on
  // the x64 Windows runner and must not fall back to host-native node-gyp.
  ignoredBuiltDependencies: [
    ...(packageJson.pnpm?.ignoredBuiltDependencies || []),
    "bufferutil",
    "utf-8-validate",
  ],
};
writeFileSync(join(staging, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n');
for (const file of ['pnpm-lock.yaml', '.npmrc']) {
  if (existsSync(join(almaRoot, file))) cpSync(join(almaRoot, file), join(staging, file));
}
// Windows exposes pnpm through a generated .cmd shim. Run it through the
// shell because Node cannot execute .cmd files directly with shell disabled.
execFileSync('pnpm', ['install', '--frozen-lockfile', '--prod'], {
  cwd: staging,
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    npm_config_platform: platform,
    npm_config_arch: arch,
    npm_config_target: nodeVersion,
    npm_config_runtime: 'node',
    npm_config_build_from_source: 'false',
  },
  stdio: 'inherit',
});
const modules = join(staging, 'node_modules');
if (!existsSync(modules)) throw new Error(`目标 Alma native modules 未生成: ${modules}`);
// Keep symlinks verbatim: the default cpSync resolves relative links (pnpm's
// node_modules/.bin entries) to absolute paths inside this staging directory,
// which is deleted on the next line and would leave the copied modules broken.
cpSync(modules, out, { recursive: true, verbatimSymlinks: true });
rmSync(staging, { recursive: true, force: true });
console.log(JSON.stringify({ ok: true, target, out }));
