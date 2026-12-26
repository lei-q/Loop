import { createHash } from "node:crypto";
import { Confidence, type Outcome } from "../shared/confidence.ts";
import type { EdgeAction } from "./page-graph.ts";

/**
 * playbook：某一类任务（任务模板）在某个 app 里怎么一步步做（知识分册：任务层知识）。
 * 由裁判通过的运行抽象而来：任务描述里引号中的对象值换成参数，输入的文字换成参数占位；
 * 每一步记下动作前后所在的页面节点，执行时据此确认没有走偏。
 * 同一页面内的动作（如先清空再输入）也是步骤，所以步骤直接保存动作，不只引用页面图的边。
 */

/** 参数占位：输入的文字等对象值，执行时换成本次任务的参数。单参数用这种写法（旧流程兼容）。 */
export const PARAM = "{{参数}}";

/**
 * 第 index 个参数的占位。只有一个参数时用 {{参数}}（与旧流程一致）；
 * 多个参数时用 {{参数1}}、{{参数2}}，否则复用时会一律填成第一个值。
 */
export function paramToken(index: number, count: number): string {
  return count <= 1 ? PARAM : `{{参数${index + 1}}}`;
}

const PARAM_TOKEN = /^\{\{参数(\d*)\}\}$/;

export function isParamToken(v: unknown): v is string {
  return typeof v === "string" && PARAM_TOKEN.test(v);
}

/** 占位是第几个参数（从 0 数）；不是占位返回 -1。 */
export function paramIndexOf(v: unknown): number {
  if (!isParamToken(v)) return -1;
  const n = PARAM_TOKEN.exec(v)![1];
  return n ? Number(n) - 1 : 0;
}

export interface PlaybookStep {
  /** 动作前应当所在的页面节点。 */
  from: string;
  action: EdgeAction;
  /** 动作后应当到达的页面节点（可能与 from 相同）。 */
  to: string;
}

export interface Playbook {
  revision?: import("./revision.ts").Revision;
  dependencies?: import("./revision.ts").EdgeDependency[];
  /** 多个流程归纳的只读前缀，保留各来源的引用。 */
  sources?: string[];
  id: string;
  app: string;
  /** 任务模板：引号中的对象值换成 “{参数}”。 */
  template: string;
  steps: PlaybookStep[];
  outcomes: Outcome[];
  invalid: boolean;
}

const QUOTED = /[“"「]([^”"」]{1,})[”"」]/g;

/** 只归一礼貌前缀和明确的搜索动词。保留应用、参数槽、数量和禁止条件。 */
export function templateKey(template: string): string {
  const bare = template.trim().replace(/^(?:请帮我|麻烦帮我|帮我|请)(?=在|打开|查找|搜索|搜一下)/, "");
  if (!bare.includes("{参数")) return bare;
  return bare.replace(/(?:查找|搜一下|搜索|搜)\s*(?=“\{参数\d*\}”)/g, "搜索");
}

/**
 * 任务描述 → 模板与参数。
 * 例：在小红书搜索“露营”… → 在小红书搜索“{参数}”…，["露营"]；
 *     单个参数保持 {参数}，多个参数用 {参数1}/{参数2}（否则值不同也会被当成同一个模板）。
 */
export function templateOf(taskText: string): { template: string; params: string[] } {
  const params: string[] = [];
  const matches = [...taskText.matchAll(QUOTED)];
  // 先把参数收集齐，再决定用不用编号
  for (const m of matches) params.push(m[1] ?? "");
  let i = 0;
  const template = taskText.replace(QUOTED, () => {
    const token = params.length <= 1 ? "“{参数}”" : `“{参数${++i}}”`;
    return token;
  });
  return { template: template.trim(), params };
}

export function playbookIdFor(app: string, template: string, steps: readonly PlaybookStep[]): string {
  return `pb-${createHash("sha256").update(JSON.stringify([app, template, steps])).digest("hex").slice(0, 12)}`;
}

/** 把模板里的参数占位换成具体值（复验时用占位参数跑一次只读路径）。编号占位各填各的。 */
export function fillTemplate(template: string, values: readonly string[]): string {
  let i = 0;
  const fallback = values[values.length - 1] ?? "测试";
  return template
    .replace(/\{参数(\d+)\}/g, (_m, n: string) => values[Number(n) - 1] ?? fallback)
    .replace(/\{参数\}/g, () => values[i++] ?? fallback);
}

export type PlaybookState = "candidate" | "trusted" | "invalid";

export function playbookState(pb: Playbook, now: number): PlaybookState {
  if (pb.invalid) return "invalid";
  return new Confidence(pb.outcomes).isTrusted(now) ? "trusted" : "candidate";
}

/** 把步骤里的参数占位换成本次任务的参数；{{参数N}} 按序号取。 */
export function instantiate(action: EdgeAction, params: readonly string[]): EdgeAction {
  const sub = (v: unknown): unknown => {
    const idx = paramIndexOf(v);
    if (idx < 0) return v;
    return params[idx] ?? params[0] ?? v;
  };
  const args = Object.fromEntries(Object.entries(action.args).map(([k, v]) => [k, sub(v)]));
  return { ...action, args };
}
