import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const source = process.env.LOOP_ALMA_CANDIDATE ? resolve(process.env.LOOP_ALMA_CANDIDATE) : null;
if (!source) throw new Error('请提供 LOOP_ALMA_CANDIDATE 指向 Alma 候选源码');
const lock = JSON.parse(readFileSync(join(root, 'integrations/alma/lock.json'), 'utf8'));
const packageJson = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const commit = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const required = [
  'server-go/cmd/alma-server',
  'server-go/internal/toolapproval',
  'server-go/internal/userquestion',
  'electron/skills/skillsManager.ts',
  'electron/tools/skill.ts',
  'electron/tools/task.ts',
  'electron/server.ts',
];
const missing = required.filter(relative => !existsSync(join(source, relative)));
const read = relative => existsSync(join(source, relative)) ? readFileSync(join(source, relative), 'utf8') : '';
const routeFiles = ['server-go/internal/server/server.go', 'server-go/internal/server/routes.go', 'electron/server.ts'];
const routeText = routeFiles.map(read).join('\n');
const routes = [...new Set([...routeText.matchAll(/(?:Handle|app\.(?:get|post|put|delete))\s*\(?(?:http\.Method\w+\s*,\s*)?["']([^"']+)["']/g)].map(match => match[1]))].sort();
const report = {
  ok: missing.length === 0,
  locked: { version: lock.version, tag: lock.tag, commit: lock.commit },
  candidate: { version: packageJson.version, commit },
  versionChanged: packageJson.version !== lock.version,
  commitChanged: commit !== lock.commit,
  missingEntrypoints: missing,
  routeSample: routes.slice(0, 200),
  routeCount: routes.length,
  generatedAt: new Date().toISOString(),
};
const output = process.env.LOOP_ALMA_UPGRADE_REPORT;
if (output) writeFileSync(resolve(output), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
if (!report.ok) process.exit(1);
