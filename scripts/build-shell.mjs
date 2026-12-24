import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function runBuildScript(script, ...args) {
  const options = { stdio: 'inherit' };
  try {
    execFileSync('sh', [script, ...args], options);
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'ENOENT') throw error;

    // Git for Windows often puts only Git/cmd on PATH. Its bin/sh.exe
    // launcher also makes Unix tools like dirname and cp available.
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
    const shell = git.status === 0 && resolve(git.stdout.trim(), '../../../bin/sh.exe');
    if (!shell || !existsSync(shell)) {
      throw new Error('找不到 sh.exe。请安装 Git for Windows 并确保 git 在 PATH 中，或将 sh.exe 所在目录加入 PATH。', { cause: error });
    }
    execFileSync(shell, [script, ...args], options);
  }
}
