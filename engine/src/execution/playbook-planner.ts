import type { Playbook } from "../knowledge/playbook.ts";
import type { PageIndex, StartNavigator } from "./knowledge-adapters.ts";
import type { Planner } from "./loop.ts";
import { ReplayPlanner } from "./replay.ts";

export class PlaybookPlanner extends ReplayPlanner {
  constructor(opts: {
    playbook: Playbook;
    params: readonly string[];
    inner: Planner;
    pages: PageIndex;
    applies?: (subgoalId: string) => boolean;
    navigator?: StartNavigator;
  }) {
    const { playbook, ...options } = opts;
    super({
      ...options,
      // 老快照沿用原有 ID，新增记录固定内容版本。
      source: { kind: "playbook", id: playbook.id, version: playbook.revision?.version ?? playbook.id },
      environments: playbook.revision?.environments,
      name: "已按以往经验",
      app: playbook.app,
      steps: playbook.steps.map(({ from, to, action }) => ({ ...action, from, to })),
    });
  }
}
