import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * 架构依赖规则：由 npm test 强制执行（见 dependency-rules.test.ts）。
 * 规则来源：核心架构设计方案第 9 节、ADR 0001。
 */
export interface DependencyRule {
  name: string;
  /** 匹配被禁止的模块名（import 的目标）。 */
  forbidden: RegExp;
  /** 允许使用这些模块的目录（相对 src/，以 / 结尾）。 */
  allowedIn: string[];
  /** 给出时改为“只在这些目录中禁止”，其余目录允许（用于约束上游不得依赖下游）。 */
  deniedIn?: string[];
  reason: string;
}

export const RULES: DependencyRule[] = [
  {
    name: "kernel-no-pi",
    // pi 现在的 npm 作用域，以及改名前的旧作用域
    forbidden: /^@(earendil-works|mariozechner)\//,
    allowedIn: ["models/"],
    reason: "内核禁止依赖 pi，pi 只能出现在模型接入上下文的适配层（方案第 9 节）",
  },
  {
    name: "knowledge-readers",
    forbidden: /^\.\.\/knowledge\//,
    allowedIn: ["execution/", "evolution/", "feedback/"],
    reason: "只有任务执行、进化、回流可以使用知识上下文（CONTEXT-MAP）",
  },
  {
    name: "knowledge-is-upstream",
    forbidden: /^\.\.\/(execution|governance|device|skills|evolution|feedback)\//,
    allowedIn: [],
    deniedIn: ["knowledge/"],
    reason: "知识是上游，不能依赖任务执行、安全治理等下游上下文",
  },
  {
    name: "shared-kernel-standalone",
    forbidden: /^\.\.\//,
    allowedIn: [],
    deniedIn: ["shared/"],
    reason: "共享内核不能依赖任何上下文",
  },
];

export interface Violation {
  file: string;
  line: number;
  specifier: string;
  rule: string;
  reason: string;
}

/** 提取源码中所有模块引用：静态 import/export from、副作用 import、动态 import()、require()。 */
export function extractSpecifiers(source: string): { specifier: string; line: number }[] {
  const patterns = [
    /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
  ];
  const found = new Map<number, { specifier: string; line: number }>();
  for (const re of patterns) {
    for (const m of source.matchAll(re)) {
      const index = m.index ?? 0;
      const specifier = m[2]!;
      const at = index + m[0].lastIndexOf(specifier);
      if (!found.has(at)) found.set(at, { specifier, line: lineOf(source, at) });
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** 检查一个文件；relPath 为相对 src/ 的路径，用 / 分隔。 */
export function checkFile(relPath: string, source: string, rules: DependencyRule[] = RULES): Violation[] {
  const violations: Violation[] = [];
  for (const { specifier, line } of extractSpecifiers(source)) {
    for (const rule of rules) {
      if (!rule.forbidden.test(specifier)) continue;
      if (rule.deniedIn ? !rule.deniedIn.some((dir) => relPath.startsWith(dir)) : rule.allowedIn.some((dir) => relPath.startsWith(dir))) continue;
      violations.push({ file: relPath, line, specifier, rule: rule.name, reason: rule.reason });
    }
  }
  return violations;
}

/** 扫描 src/ 下全部 .ts 文件。 */
export function checkTree(srcDir: string, rules: DependencyRule[] = RULES): Violation[] {
  const out: Violation[] = [];
  for (const entry of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
    if (!/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry)) continue;
    const rel = relative(srcDir, join(srcDir, entry)).split(sep).join("/");
    out.push(...checkFile(rel, readFileSync(join(srcDir, entry), "utf8"), rules));
  }
  return out;
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}
