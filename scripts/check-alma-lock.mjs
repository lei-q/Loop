import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const lockPath = join(root, 'integrations', 'alma', 'lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
for (const key of ['repository', 'version', 'tag', 'commit', 'packageManager']) {
  if (typeof lock[key] !== 'string' || !lock[key]) throw new Error(`Alma lock 缺少 ${key}`);
}
if (!/^v\d+\.\d+\.\d+$/.test(lock.tag)) throw new Error(`Alma tag 不是正式版本: ${lock.tag}`);
if (!/^[0-9a-f]{40}$/.test(lock.commit)) throw new Error(`Alma commit 不是完整 SHA: ${lock.commit}`);
if (lock.tag !== `v${lock.version}`) throw new Error(`Alma tag/version 不一致: ${lock.tag} / ${lock.version}`);

const source = process.env.LOOP_ALMA_SOURCE ? resolve(process.env.LOOP_ALMA_SOURCE) : null;
if (source) {
  const packageJson = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  if (packageJson.version !== lock.version) throw new Error(`Alma 源码版本不匹配: ${packageJson.version} != ${lock.version}`);
  const commit = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (commit !== lock.commit) throw new Error(`Alma 源码 commit 不匹配: ${commit} != ${lock.commit}`);
  for (const relative of [
    'server-go/cmd/alma-server',
    'server-go/internal/toolapproval',
    'server-go/internal/userquestion',
    'electron/skills/skillsManager.ts',
    'electron/tools/skill.ts',
    'electron/tools/task.ts',
    'electron/server.ts',
  ]) {
    if (!existsSync(join(source, relative))) throw new Error(`Alma 源码缺少关键入口: ${relative}`);
  }
}

const bundle = process.env.LOOP_ALMA_BUNDLE ? resolve(process.env.LOOP_ALMA_BUNDLE) : null;
if (bundle) {
  const versionFile = join(bundle, 'VERSION');
  if (!existsSync(versionFile)) throw new Error(`Alma bundle 缺少 VERSION: ${bundle}`);
  const version = readFileSync(versionFile, 'utf8').trim();
  if (version !== `alma-server ${lock.version}`) throw new Error(`Alma bundle 版本不匹配: ${version}`);
}

console.log(JSON.stringify({ ok: true, version: lock.version, tag: lock.tag, commit: lock.commit, source, bundle }));
