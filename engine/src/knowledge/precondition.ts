import { edgeVersion, playbookVersion } from "./revision.ts";
import type { PageGraph, PageNode } from "./page-graph.ts";
import type { Playbook } from "./playbook.ts";

/**
 * 静态前置核对：这条流程**现在还能不能跑**。
 *
 * 过期检测（staleness）看的是「多久没成功」，是事后的；这里看的是页面图本身：
 * 流程引用的页面节点还在不在、起点页还能不能认出来。页面图重建或节点失效之后，
 * 硬按流程重放只会得到一串「当前页面不是这一步的起点」，然后交给模型瞎走。
 *
 * 做的是判定，不改知识：不可用只是这次不召回，要不要淘汰由复验与进化决定。
 */

export interface PreconditionResult {
  ok: boolean;
  /** 为什么不可用；可用时为空。 */
  problems: string[];
}

export function checkPrecondition(pb: Playbook, graph: PageGraph | undefined): PreconditionResult {
  if (pb.invalid) return { ok: false, problems: ["流程已标记失效"] };
  if (pb.steps.length === 0) return { ok: false, problems: ["流程没有步骤"] };
  if (!graph) return { ok: false, problems: [`没有 ${pb.app} 的页面图：流程引用的页面无法核对`] };

  const problems: string[] = [];
  if (pb.revision && pb.revision.version !== playbookVersion(pb)) problems.push("流程内容与入库版本不一致");
  for (const dependency of pb.dependencies ?? []) {
    const step = pb.steps[dependency.index];
    const edge = graph.edge(dependency.id);
    if (!step || !edge || edge.invalid || dependency.version !== edgeVersion(edge) || dependency.version !== edgeVersion(step)) {
      problems.push("第 " + (dependency.index + 1) + " 步依赖的导航边已变化或失效");
    }
  }
  const missing = new Map<string, number[]>();
  pb.steps.forEach((step, i) => {
    for (const id of [step.from, step.to]) {
      if (!graph.node(id)) {
        const at = missing.get(id) ?? [];
        at.push(i + 1);
        missing.set(id, at);
      } else if (graph.node(id)?.invalid && id !== pb.steps[0]!.from) {
        problems.push(`第 ${i + 1} 步引用的页面 ${id} 已标记失效`);
      }
    }
  });
  for (const [id, steps] of missing) {
    // 只有「第 1 步的起点」才叫起点页；第 1 步的终点仍然是第 1 步引用的页面
    const where = id === pb.steps[0]!.from ? `起点页 ${id}` : `第 ${steps.join("、")} 步引用的页面 ${id}`;
    problems.push(`${where} 已不在页面图里`);
  }

  const start = pb.steps[0]!.from;
  const startNode: PageNode | undefined = graph.node(start);
  if (startNode) {
    if (startNode.invalid) problems.push(`起点页 ${start} 已标记失效`);
    if (!recognizable(startNode)) problems.push(`起点页 ${start} 没有可识别特征（没有指纹或骨架），认不出来`);
  }
  return { ok: problems.length === 0, problems };
}

/** 能不能从画面上认出这个节点：有指纹，或有指纹的骨架摘要。 */
function recognizable(n: PageNode): boolean {
  return n.fingerprints.length > 0;
}
