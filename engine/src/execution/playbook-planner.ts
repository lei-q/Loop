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
      // Playbook ID 由应用、任务模板和完整步骤的内容生成。
      source: { kind: "playbook", id: playbook.id, version: playbook.id },
      name: "已按以往经验",
      app: playbook.app,
      steps: playbook.steps.map(({ from, to, action }) => ({ ...action, from, to })),
    });
  }
}
