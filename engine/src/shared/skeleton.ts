import { createHash } from "node:crypto";

/**
 * 页面骨架摘要（共享内核）：把控件树骨架的每一项（层级 | 类名 | resource-id）哈希成 32 位整数，
 * 去重后升序排列。设备与感知计算它，知识用它比较两个页面是否是同一类页面。
 */
export function sketchOf(entries: Iterable<string>): number[] {
  const out = new Set<number>();
  for (const e of entries) out.add(createHash("sha1").update(e).digest().readUInt32BE(0));
  return [...out].sort((a, b) => a - b);
}

/** 两个骨架摘要的 Jaccard 相似度（交集 / 并集），输入须为升序去重数组。 */
export function jaccard(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  let i = 0;
  let j = 0;
  let inter = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      inter++;
      i++;
      j++;
    } else if (a[i]! < b[j]!) i++;
    else j++;
  }
  return inter / (a.length + b.length - inter);
}
