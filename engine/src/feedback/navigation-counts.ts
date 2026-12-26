import { createHash } from "node:crypto";
import type { NavigationFailure, NavigationPage, NavigationSample } from "./navigation-sample.ts";

export interface NavigationCount {
  day: string;
  source: string;
  result: string;
  count: number;
}

export const MAX_NAVIGATION_COUNTS = 256;
export function navigationSince(now: number): string {
  return new Date(now - 13 * 86_400_000).toISOString().slice(0, 10);
}

// 固定字段顺序，JSON 传输重新排序后仍可与案例匹配。只对已校验的公共页面结构取摘要。
function pageKey(page: NavigationPage) {
  return [page.skeleton, page.layout, page.anchors, page.containers, page.input, page.dynamic];
}

function digest(fields: unknown[]) {
  return "nav-" + createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 24);
}

export function navigationKey(entry: NavigationSample | NavigationFailure, knowledge: string | null) {
  const source = digest([knowledge, entry.version, entry.language, entry.operation, entry.label, pageKey(entry.from)]);
  const result = "reason" in entry ? entry.reason : digest(pageKey(entry.to));
  return { source, result };
}

export function countKey(row: Omit<NavigationCount, "count">) {
  return [row.day, row.source, row.result].join("/");
}
