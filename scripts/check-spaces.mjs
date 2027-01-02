import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import ts from 'typescript';

const text = s => typeof s === 'string' && s.trim().length > 0;
const capabilities = new Set(['accounts', 'publish', 'devices', 'analytics', 'skills', 'tasks', 'comments', 'calendar', 'navigation', 'insights', 'monitor', 'adapt', 'conversation', 'creative', 'recording', 'aigc', 'meeting']);

// 静态检查源代码的依赖方向，不是隔离不可信代码的沙箱。
function checkImports(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    const reject = spec => { throw new Error(`${file}: 只能依赖本空间、React 和 Space SDK，发现 ${spec}`); };
    if (entry.isSymbolicLink()) reject('符号链接');
    if (entry.isDirectory()) { checkImports(root, file); continue; }
    if (!/\.[cm]?[jt]sx?$|\.css$/i.test(file)) continue;
    const source = readFileSync(file, 'utf8');
    function check(spec) {
      if (['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].includes(spec)) return;
      const path = resolve(dirname(file), spec);
      const sdk = resolve(root, '../sdk');
      if (!spec.startsWith('.') || (![sdk, sdk + '.ts'].includes(path) && !path.startsWith(resolve(root) + sep))) reject(spec);
    }
    if (file.endsWith('.css')) {
      for (const match of source.matchAll(/@import\s+["']([^"']+)|url\(\s*["']?([^"')]+)/g)) {
        const spec = match[1] ?? match[2];
        if (!spec.startsWith('data:') && !spec.startsWith('#')) check(spec);
      }
      continue;
    }
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) check(node.moduleSpecifier.text);
      if (ts.isExternalModuleReference(node)) check(node.expression.text);
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isPropertyAccessExpression(expr) && ['glob', 'globEager'].includes(expr.name.text) && ts.isMetaProperty(expr.expression)) reject('import.meta.glob');
        if (expr.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expr) && expr.text === 'require')) {
          const arg = node.arguments[0];
          if (!arg || !ts.isStringLiteralLike(arg)) reject('动态依赖');
          check(arg.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  }
}

export function checkSpaces(root = 'spaces') {
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const path = join(root, dir.name);
    const m = JSON.parse(readFileSync(join(path, 'space.json'), 'utf8'));
    const check = (ok, field) => { if (!ok) throw new Error(`${path}: 空间协议不匹配，请检查 ${field}`); };
    check(m.protocol === 1, 'protocol');
    check(m.id === dir.name && /^[a-z][a-z0-9-]{0,47}$/.test(m.id), 'id');
    check(/^\d+\.\d+\.\d+$/.test(m.version), 'version');
    check(text(m.name) && text(m.short) && ([...m.short].length <= 3 || /^[A-Z]{4}$/.test(m.short)) && text(m.desc), 'name / short / desc');
    check(/^#[\da-f]{6}$/i.test(m.color), 'color');
    check(Array.isArray(m.features) && m.features.length && m.features.every(text), 'features');
    check(Array.isArray(m.capabilities) && m.capabilities.every(c => capabilities.has(c)), 'capabilities');
    check(m.order === undefined || (Number.isInteger(m.order) && Math.abs(m.order) <= 2147483647), 'order');
    check(m.apps === undefined || (Array.isArray(m.apps) && m.apps.every(text)), 'apps');
    check(m.skillPrefixes === undefined || (Array.isArray(m.skillPrefixes) && m.skillPrefixes.every(text)), 'skillPrefixes');
    check(m.iconPath === undefined || text(m.iconPath), 'iconPath');
    checkImports(path);
    check(statSync(join(path, 'index.tsx'), { throwIfNoEntry: false })?.isFile(), 'index.tsx');
  }
}
