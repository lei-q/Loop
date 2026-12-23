import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, symlinkSync, unlinkSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function available(port) {
  return new Promise((ok, fail) => {
    const probe = createServer();
    probe.once('error', err => ['EACCES', 'EADDRINUSE'].includes(err.code) ? ok(false) : fail(err));
    probe.listen(port, 'localhost', () => probe.close(() => ok(true)));
  });
}

async function isLoopDevServer(port) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 800);
  try {
    const response = await fetch(`http://localhost:${port}/`, { signal: controller.signal });
    if (!response.ok) return false;
    const html = await response.text();
    return /<title>LOOP<\/title>/i.test(html) || html.includes('/src/main.tsx');
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function choosePort(args, env, canBind = available) {
  // Native devUrl is fixed. Let Vite report the original error in strict mode.
  if (env.TAURI_ENV_PLATFORM || env.TAURI_DEV_HOST || env.TAURI_ENV_ARCH ||
      args.some(a => /^--(port|strictPort|strict-port)(=|$)/.test(a))) return;
  if (await canBind(1420)) return 1420;
  // Port 0 asks Vite for an OS-assigned port if the fallback range is reserved too.
  for (const port of [5173, 5174, 0]) if (await canBind(port)) return port;
  throw new Error('No free preview port. Specify one with pnpm dev --port <number>.');
}

export function devRoot(project) {
  if (process.platform !== 'win32' || !project.includes('#')) return { root: project };
  // A junction points at the live sources without renaming the checkout or reserving a drive.
  const dir = mkdtempSync(join(tmpdir(), 'loop-vite-'));
  const root = join(dir, 'app');
  try {
    symlinkSync(project, root, 'junction');
  } catch (err) {
    rmdirSync(dir);
    throw err;
  }
  return { root, close() { unlinkSync(root); rmdirSync(dir); } };
}

async function run(args) {
  const project = realpathSync.native(process.cwd());
  const fixedTauriPort = process.env.TAURI_ENV_PLATFORM || process.env.TAURI_DEV_HOST || process.env.TAURI_ENV_ARCH;
  if (fixedTauriPort && !(await available(5173)) && await isLoopDevServer(5173)) {
    console.log('Loop Vite 已在 http://localhost:5173 运行，复用现有开发服务。');
    return;
  }
  const port = await choosePort(args, process.env);
  if (port !== undefined && port !== 1420) {
    console.log(`Port 1420 unavailable; using ${port || 'an OS-assigned port'} for browser preview.`);
    args.push('--port', String(port));
  }
  const { root, close } = devRoot(project);
  const flags = [];
  const env = { ...process.env };
  if (close) {
    process.once('exit', close);
    // Preserve the junction, but resolve pnpm's package links before running Node.
    flags.push('--preserve-symlinks', '--preserve-symlinks-main');
    const fromDom = createRequire(realpathSync.native('node_modules/react-dom/package.json'));
    const fromTemporal = createRequire(realpathSync.native('node_modules/@js-temporal/polyfill/package.json'));
    env.LOOP_DEV_JSBI = join(root, relative(project, fromTemporal.resolve('jsbi')));
    env.LOOP_DEV_SCHEDULER = join(root, relative(project, fromDom.resolve('scheduler')));
  }
  const cli = relative(project, realpathSync.native('node_modules/vite/bin/vite.js'));
  const child = spawn(process.execPath, [...flags, join(root, cli), ...args], { cwd: root, env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(process.argv.slice(2));
}
