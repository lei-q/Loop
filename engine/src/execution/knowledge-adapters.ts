import type { KnowledgeStore } from "../knowledge/store.ts";
import type { PageKind } from "../shared/page-kind.ts";
import type { PlannedAction } from "./loop.ts";
import type { NavigationKnowledge } from "./navigation.ts";

/** 页面索引端口：按指纹查到页面图节点与页面类型。 */
export interface PageIndex {
  lookup(
    app: string,
    fingerprint: string | null,
    sketch?: readonly number[],
    activity?: string | null,
  ): { nodeId: string; kind: PageKind; name: string; matchedBy?: "exact" | "similar"; similarity?: number } | null;
  /** 这个页面上，对这类任务（意图）走过弯路的动作（负向标注，按时间衰减）。没有知识时可以不提供。 */
  negativeHints?(app: string, nodeId: string, intent: string, now: number): Array<{ label: string; toName: string }>;
}

/** 用知识库提供导航知识：节点的 deep link、从首页走过去的路径。 */
export function navigationFrom(store: KnowledgeStore): NavigationKnowledge {
  return {
    deepLinkFor: (fp) => store.deepLinkFor(fp),
    pathFromHome: (fp) =>
      store.pathFromHome(fp)?.map(
        (a): PlannedAction => ({ primitive: a.primitive, channel: a.target ? "L1" : "L0", args: a.args, target: a.target, targetKey: null, inverse: null }),
      ) ?? null,
  };
}

/** 起点导航端口：把当前页面带回流程的起点页（页面图里记过的动作）。 */
export interface StartNavigator {
  /** 从当前页面到起点页的动作序列；走不过去返回 null。 */
  route(app: string, fromNodeId: string, targetNodeId: string): PlannedAction[] | null;
  /** 首页节点 id：用来判断「是不是已经在首页」。 */
  homeNodeId(app: string): string | null;
}

export function startNavigatorFrom(store: KnowledgeStore, intent = ""): StartNavigator {
  return {
    route: (app, from, target) =>
      store.routeBetween(app, from, target, intent)?.map(
        (a): PlannedAction => ({ primitive: a.primitive, channel: a.target ? "L1" : "L0", args: a.args, target: a.target, targetKey: null, inverse: null }),
      ) ?? null,
    homeNodeId: (app) => store.homeNodeId(app),
  };
}
