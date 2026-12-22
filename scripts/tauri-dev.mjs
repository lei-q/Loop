import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

function stopPreviousDevInstance() {
  if (process.platform !== 'win32') return;
  const target = resolve(process.cwd(), 'target/debug/echo-hand.exe').replace(/'/g, "''");
  if (!existsSync(target)) return;
  const command = `
    $target = '${target}';
    $all = @(Get-CimInstance Win32_Process);
    $app = $all | Where-Object { $_.Name -eq 'echo-hand.exe' -and $_.ExecutablePath -eq $target } | Select-Object -First 1;
    if ($app) {
      $p = $app;
      while ($p) {
        $parent = $all | Where-Object { $_.ProcessId -eq $p.ParentProcessId } | Select-Object -First 1;
        if (-not $parent) { break }
        if ($parent.CommandLine -match 'tauri[\\\\/].*dev|tauri["'']?\\s+dev') { $app = $parent; break }
        $p = $parent;
      }
      taskkill /PID $app.ProcessId /T /F | Out-Null;
      Write-Output "已结束旧的 Loop 开发实例 $($app.ProcessId)";
    }
  `;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], { encoding: 'utf8' }).trim();
    if (output) console.log(output);
  } catch {
    // If the old process already exited between inspection and taskkill, continue.
  }
}

const args = process.argv.slice(2);
// Separate checkouts can share Cargo's target directory, even when restored
// manifests have older timestamps than the previous build.
if (args[0] === 'dev' || args[0] === 'build') {
  const root = resolve(import.meta.dirname, '../spaces');
  const hash = createHash('sha256').update(root);
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name).sort();
  for (const dir of dirs) {
    hash.update('\0').update(dir).update('\0').update(readFileSync(resolve(root, dir, 'space.json')));
  }
  process.env.LOOP_SPACE_CATALOG = hash.digest('hex');
}
if (args[0] === 'dev') stopPreviousDevInstance();

const cli = createRequire(import.meta.url).resolve('@tauri-apps/cli/tauri.js');
const child = spawn(process.execPath, [cli, ...args], { stdio: 'inherit' });
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
});
