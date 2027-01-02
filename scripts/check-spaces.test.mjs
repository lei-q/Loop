import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSpaces } from './check-spaces.mjs';

const manifest = { id: 'team-demo', name: '团队示例', short: '示例', color: '#101010', desc: '展示账号', features: ['账号列表'], protocol: 1, version: '1.0.0', capabilities: ['accounts'] };

test('新团队的目录不需要注册；无效清单和缺失入口在构建时拒绝', t => {
  const root = mkdtempSync(join(tmpdir(), 'loop-test-spaces-'));
  t.after(() => rmSync(root, { recursive: true }));
  const dir = join(root, manifest.id);
  mkdirSync(dir);
  const save = patch => writeFileSync(join(dir, 'space.json'), JSON.stringify({ ...manifest, ...patch }));
  save({});
  assert.throws(() => checkSpaces(root), /index.tsx/);
  writeFileSync(join(dir, 'index.tsx'), 'export default function Demo() { return null; }');
  assert.doesNotThrow(() => checkSpaces(root));
  save({ short: 'AIGC', capabilities: ['aigc'] });
  assert.doesNotThrow(() => checkSpaces(root));
  for (const patch of [{ short: '四字名称' }, { short: 'ABCDE' }, { protocol: 2 }, { id: 'ops' }, { id: 'wrong' }, { capabilities: ['unknown'] }, { color: 'red' }]) {
    save(patch);
    assert.throws(() => checkSpaces(root), /空间协议不匹配/);
  }
});

test('运营与普通空间使用相同规则，禁止绕过 SDK 或依赖其他空间', t => {
  const root = mkdtempSync(join(tmpdir(), 'loop-ops-'));
  t.after(() => rmSync(root, { recursive: true }));
  const dir = join(root, 'ops');
  mkdirSync(dir);
  writeFileSync(join(dir, 'space.json'), JSON.stringify({ ...manifest, id: 'ops', capabilities: ['analytics', 'skills'], skillPrefixes: ['xhs.'] }));
  writeFileSync(join(dir, 'index.tsx'), 'import type { SpaceProps } from "../sdk"; export default function Page(p: SpaceProps) { return null; }');
  assert.doesNotThrow(() => checkSpaces(root));
  for (const code of ['import "../../src/loop/api"', 'export * from "../broadcast"', 'import("@tauri-apps/api/core")', 'import(somePath)', 'import.meta.glob("../../src/*")']) {
    writeFileSync(join(dir, 'helper.ts'), code);
    assert.throws(() => checkSpaces(root), /SDK/);
  }
});
