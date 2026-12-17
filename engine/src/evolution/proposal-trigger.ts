import type { FailureTag } from "../trajectory/events.ts";
import type { AnalysisResult } from "./analyzer.ts";
import type { ProposalKind } from "./proposals.ts";

/**
 * 把周期分析结果接进提案队列（12-15 计划 Task 4）：同一失败标签在多个 app 上重复出现时，
 * 生成一条带证据的待审提案。纯函数，只产出草稿；是否采纳只能由用户或维护方决定。
 * 环境因素、人为取消与中断只用于诊断统计，不生成能力改进提案。
 */

export interface ProposalDraft {
  kind: ProposalKind;
  createdAt: string;
  evidence: { runIds: string[]; summary: string };
  trigger: string;
  expiresAt: string;
}

/** 不进入能力改进提案的失败标签：环境问题、其他（含人为取消/中断）。 */
const EXCLUDED_TAGS: ReadonlySet<FailureTag> = new Set(["environment", "other"]);

/** 建议类型：看错/判错需要训练数据；其余重复失败先建议复核规则。 */
function kindFor(tag: FailureTag): ProposalKind {
  if (tag === "perception" || tag === "judge_error") return "training_data";
  return "relax_rule";
}

const MAX_EVIDENCE = 20;

export function proposalsFromAnalysis(input: {
  analysis: AnalysisResult;
  createdAt: string;
  expiresAt: string;
  minRuns?: number;
  minApps?: number;
}): ProposalDraft[] {
  const minRuns = input.minRuns ?? 3;
  const minApps = input.minApps ?? 3;
  // 按失败标签跨 app 汇总（簇是按标签 + app 分的，提案看的是同一类失败是否在多个 app 上重复）
  const byTag = new Map<FailureTag, { runs: number; apps: Set<string>; runIds: string[] }>();
  for (const c of input.analysis.failureClusters) {
    if (EXCLUDED_TAGS.has(c.primary)) continue;
    if (c.count <= 0) continue;
    const row = byTag.get(c.primary) ?? { runs: 0, apps: new Set<string>(), runIds: [] };
    row.runs += c.count;
    if (c.app) row.apps.add(c.app);
    for (const id of c.runIds) if (row.runIds.length < MAX_EVIDENCE && !row.runIds.includes(id)) row.runIds.push(id);
    byTag.set(c.primary, row);
  }
  const out: ProposalDraft[] = [];
  for (const [tag, row] of [...byTag.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (row.runs < minRuns || row.apps.size < minApps) continue;
    if (row.runIds.length === 0) continue;
    out.push({
      kind: kindFor(tag),
      createdAt: input.createdAt,
      evidence: {
        runIds: row.runIds,
        // 只写固定字段：失败标签、次数、app 数；不含任务原文、账号、手机号或控件文字
        summary: `失败标签「${tag}」在 ${row.apps.size} 个 app 上出现 ${row.runs} 次`,
      },
      trigger: `同类失败（${tag}）再次出现时复核`,
      expiresAt: input.expiresAt,
    });
  }
  return out;
}
